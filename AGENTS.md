# Agent Guide for nb-im

Bidirectional messaging sessions and durable notification outbox (`@nb-corp/nb-im`, Node.js >= 24.15, ESM TypeScript).

## Verification Commands

- Full gate (diff anti-slop ratchet + tests + build): `pnpm check`
- Incremental anti-slop ratchet only: `pnpm run check:slop`
- Typecheck only: `pnpm run typecheck`
- Targeted test file: `node --test --experimental-strip-types test/<file>.test.ts`

## Task -> Canonical Shared Primitives

| Task | Canonical Module / Entrypoint |
| --- | --- |
| Public runtime & IPC entrypoint | `src/index.ts` (`Runtime`, `handleIpc`) |
| Durable outbox queue & crash recovery | `src/outbox.ts` (`Outbox`) |
| Config schema & credential resolution | `src/config.ts` (`validateConfig`, `createCredentialResolver`) |
| SSRF-safe pinned IPv4 outbound HTTP | `src/http-transport.ts` (`createSafeHttpTransport`, `validateHttpEndpoint`) |
| Shared session limits, receipt helpers & text splitting | `src/session/contract.ts` (`accepted`, `failed`, `unknownReceipt`, `splitFeishuText`) |
| Session loop, reconnect backoff & cursor persistence | `src/session/loop.ts` (`createSessionRun`), `src/session/cursor.ts` (`loadSeen`, `remember`) |
| Session deduplication / shared registry | `src/session/registry.ts` (`sessionFingerprint`, `shareSession`) |
| Platform session adapters | `src/session/feishu.ts` + `feishu-sdk.ts`, `telegram.ts`, `wecom-aibot.ts`, `wechat.ts`, `onebot.ts`, `discord.ts`, `slack.ts`, `matrix.ts`, `script.ts` |
| Platform media download (SSRF-guarded) | `src/session/media-http.ts` (`downloadPlatformMedia`) |

## Un-relaxable Contracts

- **Never leak credentials** (`app_secret`, bot tokens, webhook secrets) into returned receipts, inbound events, or console logs.
- **Never auto-retry ambiguous dispatches**: an outbound send that crossed the dispatch boundary without a confirmed receipt stays `unknown`.
- **Keep `test/session-feishu.test.ts` and sibling tests real**: test against real adapter entrypoints and mock only the network/SDK transport boundary; never weaken assertions or skip tests to get green.

## Deliberate Approximations

- `feishu.ts` `loadResource` uses short bounded in-process backoff (`250ms`, `750ms`, max 2 retries via `node:timers/promises` `setTimeout` bound to the session `AbortSignal`) for transient 5xx/429/network errors; durable cross-restart media backfill belongs to the consuming ledger (`nb-hub` / `nb-collector`), not the stateless transport adapter.
- Feishu inbound mention placeholder restoration (`@_user_N` -> `@name`) replaces only keys present with a non-empty `name` in `message.mentions` and leaves structured `mentioned` / `mention_ids` metadata untouched.
