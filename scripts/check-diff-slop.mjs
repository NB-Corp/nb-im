#!/usr/bin/env node
/**
 * Incremental merge-base diff ratchet for existing repositories.
 * Checks ONLY newly added lines (plus untracked source files) and >1k-line monolith growth
 * so legacy debt never causes day-1 noise while blocking newly introduced AI slop.
 *
 * Adapted from Kiki's git merge-base baseline pattern (scripts/ccp-chaos/check-test-hygiene.mjs).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const SOURCE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.mts', '.cts',
  '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.rs',
]);

const SKIPPED_SEGMENTS = new Set([
  'node_modules', '.git', 'dist', 'build', 'target', '__pycache__', '.venv', 'venv',
]);

const SENSITIVE_FIELD_RE = /\b(?:secret|password|passwd|token|apiKey|api_key|accessToken|refreshToken|privateKey|private_key|authorization|cookie|credential|credentials)\b/i;

function toPosix(p) {
  return p.replaceAll('\\', '/');
}

function isSourceFile(relPath) {
  const posix = toPosix(relPath);
  if (posix.split('/').some((seg) => SKIPPED_SEGMENTS.has(seg))) return false;
  if (posix.startsWith('tools/anti_slop/') || posix.includes('/tools/anti_slop/')) return false;
  return SOURCE_EXTENSIONS.has(path.extname(posix).toLowerCase());
}

function isTestFile(relPath) {
  const lower = toPosix(relPath).toLowerCase();
  return (
    /(?:^|\/)(?:tests?|__tests__|fixtures)\//.test(lower) ||
    /\.(?:test|spec|integration|e2e)\.[a-z0-9]+$/.test(lower) ||
    /(?:^|\/)test_[^/]+\.py$/.test(lower) ||
    /_test\.rs$/.test(lower)
  );
}

function runGit(repoRoot, args) {
  return spawnSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
}

function resolveMergeBase(repoRoot, explicitBase) {
  if (explicitBase) {
    const mb = runGit(repoRoot, ['merge-base', explicitBase, 'HEAD']);
    if (mb.status === 0 && mb.stdout.trim()) return { baseRef: explicitBase, commit: mb.stdout.trim() };
    const rev = runGit(repoRoot, ['rev-parse', '--verify', `${explicitBase}^{commit}`]);
    if (rev.status === 0 && rev.stdout.trim()) return { baseRef: explicitBase, commit: rev.stdout.trim() };
    throw new Error(`Unable to resolve comparison base "${explicitBase}".`);
  }

  const candidates = [];
  const upstream = runGit(repoRoot, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  if (upstream.status === 0 && upstream.stdout.trim()) candidates.push(upstream.stdout.trim());
  const remoteHead = runGit(repoRoot, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']);
  if (remoteHead.status === 0 && remoteHead.stdout.trim()) candidates.push(remoteHead.stdout.trim());
  for (const fallback of ['origin/main', 'origin/master', 'main', 'master']) {
    if (!candidates.includes(fallback)) candidates.push(fallback);
  }

  for (const candidate of candidates) {
    const mb = runGit(repoRoot, ['merge-base', candidate, 'HEAD']);
    if (mb.status === 0 && mb.stdout.trim()) return { baseRef: candidate, commit: mb.stdout.trim() };
  }

  const head = runGit(repoRoot, ['rev-parse', '--verify', 'HEAD']);
  if (head.status === 0 && head.stdout.trim()) {
    return { baseRef: 'HEAD', commit: head.stdout.trim() };
  }
  throw new Error('Unable to establish git comparison baseline; pass --base <ref>.');
}

/**
 * Parse `git diff -U0` output into per-file added line entries and net line deltas.
 */
function parseUnifiedDiff(diffText) {
  const files = new Map();
  let current = null;
  let newLineNum = 0;

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) {
      const rel = line.slice(6);
      current = { rel, added: [], addedCount: 0, deletedCount: 0 };
      files.set(rel, current);
      continue;
    }
    if (line.startsWith('+++ /dev/null')) {
      current = null;
      continue;
    }
    if (!current) continue;

    if (line.startsWith('@@ ')) {
      const m = /\+(\d+)(?:,(\d+))?/.exec(line);
      newLineNum = m ? Number.parseInt(m[1], 10) : 0;
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      current.added.push({ line: newLineNum, text: line.slice(1) });
      current.addedCount += 1;
      newLineNum += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      current.deletedCount += 1;
    }
  }
  return files;
}

function collectUntrackedFiles(repoRoot) {
  const res = runGit(repoRoot, ['ls-files', '--others', '--exclude-standard']);
  if (res.status !== 0) return [];
  return res.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function findJsCommentStart(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const next = line[i + 1];
    if (quote !== null) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '/' && (next === '/' || next === '*')) {
      return i;
    }
  }
  return -1;
}

function isCommentOnly(trimmed, ext) {
  if (!trimmed) return true;
  if (ext === '.py') return trimmed.startsWith('#');
  return trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*');
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'yield', 'await', 'typeof', 'void', 'delete',
  'case', 'in', 'of', 'instanceof', 'else', 'do',
]);

function stripJsCodeLines(text) {
  const out = [];
  let line = '';
  let state = 'code';
  let regexCharClass = false;
  let lastNonSpace = '';
  let lastWord = '';
  const canStartRegex = (prev, word) =>
    prev === '' || '([{:;,=!?&|+-*~%^<>'.includes(prev) || REGEX_PRECEDING_KEYWORDS.has(word);

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1] ?? '';
    if (ch === '\r') continue;
    if (ch === '\n') {
      out.push(line);
      line = '';
      if (state === 'line' || state === 'single' || state === 'double' || state === 'regex') {
        state = 'code';
        regexCharClass = false;
      }
      continue;
    }
    if (state === 'line') { line += ' '; continue; }
    if (state === 'block') {
      if (ch === '*' && next === '/') { line += '  '; i++; state = 'code'; } else { line += ' '; }
      continue;
    }
    if (state === 'single' || state === 'double') {
      const q = state === 'single' ? "'" : '"';
      if (ch === '\\' && next !== '\n' && next !== '') { line += '  '; i++; }
      else if (ch === q) { line += ' '; state = 'code'; }
      else { line += ' '; }
      continue;
    }
    if (state === 'template') {
      if (ch === '\\' && next !== '\n' && next !== '') { line += '  '; i++; }
      else if (ch === '`') { line += ' '; state = 'code'; }
      else { line += ' '; }
      continue;
    }
    if (state === 'regex') {
      if (ch === '\\' && next !== '\n' && next !== '') { line += '  '; i++; }
      else if (ch === '[') { regexCharClass = true; line += ' '; }
      else if (ch === ']') { regexCharClass = false; line += ' '; }
      else if (ch === '/' && !regexCharClass) { line += ' '; state = 'code'; }
      else { line += ' '; }
      continue;
    }
    if (ch === '/' && next === '/') { line += '  '; i++; state = 'line'; continue; }
    if (ch === '/' && next === '*') { line += '  '; i++; state = 'block'; continue; }
    if (ch === "'") { line += ' '; state = 'single'; lastNonSpace = "'"; lastWord = ''; continue; }
    if (ch === '"') { line += ' '; state = 'double'; lastNonSpace = '"'; lastWord = ''; continue; }
    if (ch === '`') { line += ' '; state = 'template'; lastNonSpace = '`'; lastWord = ''; continue; }
    if (ch === '/' && canStartRegex(lastNonSpace, lastWord)) { line += ' '; state = 'regex'; regexCharClass = false; lastNonSpace = '/'; lastWord = ''; continue; }
    line += ch;
    if (/[A-Za-z0-9_$]/.test(ch)) {
      lastWord = /[A-Za-z0-9_$]/.test(text[i - 1] ?? '') ? lastWord + ch : ch;
      lastNonSpace = ch;
    } else if (ch !== ' ' && ch !== '\t') {
      lastWord = '';
      lastNonSpace = ch;
    }
  }
  out.push(line);
  return out;
}

function checkAddedLines(repoRoot, relPath, addedEntries) {
  const violations = [];
  const ext = path.extname(relPath).toLowerCase();
  const isJsTs = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']).has(ext);
  const isTs = new Set(['.ts', '.tsx', '.mts', '.cts']).has(ext);
  const isTest = isTestFile(relPath);

  let strippedFileLines = null;
  if (isJsTs) {
    const fullPath = path.join(repoRoot, relPath);
    try {
      if (existsSync(fullPath)) {
        strippedFileLines = stripJsCodeLines(readFileSync(fullPath, 'utf8'));
      }
    } catch {
      strippedFileLines = null;
    }
  }

  for (const entry of addedEntries) {
    const { line, text } = entry;
    const trimmed = text.trim();
    const codeLine = strippedFileLines && line >= 1 && line <= strippedFileLines.length
      ? strippedFileLines[line - 1]
      : text;

    if (isTs && !isCommentOnly(trimmed, ext) && /\bas\s+(?:unknown|any)\s+as\b/.test(codeLine)) {
      violations.push({
        file: relPath,
        line,
        rule: 'diff/no-double-type-assertion',
        snippet: trimmed.slice(0, 120),
        message: 'New double type assertion (`as unknown as` / `as any as`) bypasses type safety.',
        fix: 'Narrow via a type guard or validate at the I/O boundary instead of chaining assertions.',
      });
    }

    if (isJsTs) {
      const commentIdx = findJsCommentStart(text);
      if (commentIdx >= 0) {
        const comment = text.slice(commentIdx);
        if (/\b(?:oxlint|eslint)-disable(?:-next-line|-line)?\b/.test(comment)) {
          if (!/--\s*\S+|\b(?:SAFETY|reason)\s*:\s*\S+/i.test(comment)) {
            violations.push({
              file: relPath,
              line,
              rule: 'diff/no-unjustified-suppression',
              snippet: trimmed.slice(0, 120),
              message: 'New lint disable directive has no justification reason.',
              fix: 'Fix the lint error directly, or append `-- <concrete reason>` naming the exact rule.',
            });
          }
        }
        if (/@ts-ignore\b|@ts-nocheck\b/.test(comment)) {
          if (!/--\s*\S+|\b(?:SAFETY|reason)\s*:\s*\S+/i.test(comment)) {
            violations.push({
              file: relPath,
              line,
              rule: 'diff/no-unjustified-suppression',
              snippet: trimmed.slice(0, 120),
              message: 'New `@ts-ignore` / `@ts-nocheck` suppresses type errors without justification.',
              fix: 'Fix the underlying type error instead of silencing the compiler.',
            });
          }
        }
      }
    }

    if (ext === '.py') {
      const hashIdx = text.indexOf('#');
      if (hashIdx >= 0 && /#\s*type:\s*ignore\b/.test(text.slice(hashIdx))) {
        const hasCode = /#\s*type:\s*ignore\[[^\]]+\]/.test(text.slice(hashIdx));
        if (!hasCode) {
          violations.push({
            file: relPath,
            line,
            rule: 'diff/no-unjustified-suppression',
            snippet: trimmed.slice(0, 120),
            message: 'New bare `# type: ignore` omits the specific error code.',
            fix: 'Fix the type annotation or specify the exact error code plus a `# SAFETY:` rationale.',
          });
        }
      }
    }

    if (isTest && isJsTs && !isCommentOnly(trimmed, ext)) {
      if (/\b(?:vi|jest)\.mock\s*\(\s*['"]\.\.?\//.test(text) && /\b(?:vi|jest)\.mock\s*\(/.test(codeLine)) {
        violations.push({
          file: relPath,
          line,
          rule: 'diff/no-relative-module-mock',
          snippet: trimmed.slice(0, 120),
          message: 'New relative internal module mock (`vi.mock("./...")` / `jest.mock("../...")`) hides wiring bugs.',
          fix: 'Test real module wiring or inject a clean boundary adapter/fake instead of patching internal imports.',
        });
      }
    }

    if (isTest && ext === '.py' && !isCommentOnly(trimmed, ext)) {
      if (/\b(?:unittest\.mock\.patch|mock\.patch|mocker\.patch)\s*\(/.test(text)) {
        violations.push({
          file: relPath,
          line,
          rule: 'diff/no-relative-module-mock',
          snippet: trimmed.slice(0, 120),
          message: 'New string-target `mock.patch` tightly couples tests to private module internals.',
          fix: 'Pass a fake/stub through a real constructor or function seam instead of monkeypatching imports.',
        });
      }
    }

    if (isJsTs && !isTest && !isCommentOnly(trimmed, ext)) {
      const restSpread = /^\s*(?:export\s+)?(?:const|let|var)\s*\{\s*([^}]*),\s*\.\.\.\w+\s*\}\s*=/.exec(codeLine);
      if (restSpread && SENSITIVE_FIELD_RE.test(restSpread[1] ?? '')) {
        violations.push({
          file: relPath,
          line,
          rule: 'diff/no-denylist-object-spread',
          snippet: trimmed.slice(0, 120),
          message: 'Denylist rest-spread (`const { secret, ...rest } = obj`) leaks newly added sensitive fields across boundaries.',
          fix: 'Construct an explicit allowlist projection naming only the safe fields to forward.',
        });
      }
    }
  }

  return violations;
}

function checkMonolithGrowth(repoRoot, fileEntry, maxLines, maxDelta) {
  const fullPath = path.join(repoRoot, fileEntry.rel);
  if (!existsSync(fullPath)) return null;
  const netDelta = fileEntry.addedCount - fileEntry.deletedCount;
  if (netDelta < maxDelta) return null;
  try {
    const totalLines = readFileSync(fullPath, 'utf8').split(/\r?\n/).length;
    if (totalLines > maxLines) {
      return {
        file: fileEntry.rel,
        line: 1,
        rule: 'diff/no-monolith-growth',
        snippet: `${totalLines} lines (+${netDelta} net lines in this diff)`,
        message: `File exceeds ${maxLines} lines and grew by +${netDelta} net lines.`,
        fix: 'Extract the new cohesive responsibility into a sibling module instead of expanding a monolith file.',
      };
    }
  } catch {
    return null;
  }
  return null;
}

function main() {
  const { values } = parseArgs({
    options: {
      base: { type: 'string' },
      staged: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      'max-monolith-lines': { type: 'string', default: '1000' },
      'max-monolith-delta': { type: 'string', default: '40' },
    },
    strict: true,
  });

  const repoRootRes = runGit(process.cwd(), ['rev-parse', '--show-toplevel']);
  if (repoRootRes.status !== 0 || !repoRootRes.stdout.trim()) {
    process.stderr.write('Error: Not inside a git repository.\n');
    process.exit(2);
  }
  const repoRoot = repoRootRes.stdout.trim();
  const maxLines = Number.parseInt(values['max-monolith-lines'], 10) || 1000;
  const maxDelta = Number.parseInt(values['max-monolith-delta'], 10) || 40;

  let diffArgs;
  let baselineInfo;
  if (values.staged) {
    diffArgs = ['diff', '--cached', '-M', '-U0'];
    baselineInfo = { baseRef: 'staged', commit: 'INDEX' };
  } else {
    baselineInfo = resolveMergeBase(repoRoot, values.base);
    diffArgs = ['diff', '-M', '-U0', baselineInfo.commit];
  }

  const diffRes = runGit(repoRoot, diffArgs);
  if (diffRes.status !== 0) {
    process.stderr.write(`Error running git diff: ${diffRes.stderr}\n`);
    process.exit(2);
  }

  const parsedFiles = parseUnifiedDiff(diffRes.stdout);

  if (!values.staged) {
    for (const rel of collectUntrackedFiles(repoRoot)) {
      if (parsedFiles.has(rel) || !isSourceFile(rel)) continue;
      const fullPath = path.join(repoRoot, rel);
      if (!existsSync(fullPath)) continue;
      const lines = readFileSync(fullPath, 'utf8').split(/\r?\n/);
      parsedFiles.set(rel, {
        rel,
        added: lines.map((text, idx) => ({ line: idx + 1, text })),
        addedCount: lines.length,
        deletedCount: 0,
      });
    }
  }

  const violations = [];
  for (const [rel, entry] of parsedFiles.entries()) {
    if (!isSourceFile(rel)) continue;
    violations.push(...checkAddedLines(repoRoot, rel, entry.added));
    const mono = checkMonolithGrowth(repoRoot, entry, maxLines, maxDelta);
    if (mono) violations.push(mono);
  }

  if (values.json) {
    process.stdout.write(JSON.stringify({ baseline: baselineInfo, violations }, null, 2) + '\n');
  } else if (violations.length === 0) {
    process.stdout.write(
      `check-diff-slop: clean (base=${baselineInfo.baseRef}, files=${parsedFiles.size})\n`,
    );
  } else {
    process.stderr.write(
      `check-diff-slop: ${violations.length} violation(s) found (base=${baselineInfo.baseRef}):\n\n`,
    );
    for (const v of violations) {
      process.stderr.write(`${v.file}:${v.line} [${v.rule}] ${v.message}\n`);
      process.stderr.write(`  Line: ${v.snippet}\n`);
      process.stderr.write(`  Fix:  ${v.fix}\n\n`);
    }
  }

  process.exit(violations.length > 0 ? 1 : 0);
}

main();
