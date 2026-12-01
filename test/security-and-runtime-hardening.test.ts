import assert from 'node:assert/strict';
import test from 'node:test';
import { WebSocket } from 'ws';
import { Outbox } from '../src/outbox.ts';
import type { FeishuConnection, FeishuHandlers, OneBotTransport, RealtimeConnection, SessionCursorStore, SessionInbound } from '../src/session/contract.ts';
import { createFeishuSessionAdapter } from '../src/session/feishu.ts';
import { createOneBotSessionAdapter } from '../src/session/onebot.ts';
import { createOneBotWsTransport } from '../src/session/onebot-ws.ts';
import { createRealtimeSessionAdapter } from '../src/session/realtime.ts';

function memoryStore(): SessionCursorStore {
  const map = new Map<string, string>();
  return {
    async load(scope) { return map.get(scope); },
    async save(scope, cursor) { map.set(scope, cursor); },
  };
}

test('OneBot reverse mode requires non-empty access_token, rejects Origin header, and ignores x-self-id before auth (#5da1a)', async () => {
  assert.throws(() => createOneBotSessionAdapter({
    platform: 'qq_onebot_v11',
    mode: 'reverse',
    endpoint: 'ws://127.0.0.1:9/',
    listen_port: 0,
    instance_id: 'qq.rev.notoken',
  }, memoryStore()), /onebot_reverse_token_required/);

  assert.throws(() => createOneBotSessionAdapter({
    platform: 'qq_onebot_v11',
    mode: 'reverse',
    endpoint: 'ws://127.0.0.1:9/',
    listen_port: 0,
    access_token: '   ',
    instance_id: 'qq.rev.blanktoken',
  }, memoryStore()), /onebot_reverse_token_required/);

  const token = 'secret_onebot_token_12345';
  const inner = createOneBotWsTransport();
  let port = 0;
  const transport: OneBotTransport = {
    connect: (input) => inner.connect(input),
    download: inner.download?.bind(inner),
    async listen(input) {
      const listened = await inner.listen(input);
      port = listened.port;
      return listened;
    },
  };
  const events: SessionInbound[] = [];
  const adapter = createOneBotSessionAdapter({
    platform: 'qq_onebot_v11',
    mode: 'reverse',
    endpoint: 'ws://127.0.0.1:9/',
    listen_port: 0,
    access_token: token,
    instance_id: 'qq.rev.hardened',
    transport,
    retry_ms: 0,
  }, memoryStore());
  await adapter.start({ async admit(event) { events.push(event); return { decision: 'accepted' }; } });
  try {
    assert.ok(port > 0);
    // 1. Unauthorized client attempting to poison x-self-id must be rejected without mutating selfHeader.
    const badToken = new WebSocket(`ws://127.0.0.1:${port}/`, {
      headers: { Authorization: 'Bearer wrong_token', 'X-Self-ID': '999999' },
    });
    await new Promise((resolve) => badToken.once('close', resolve));

    // 2. Browser Origin header must be rejected even with a valid access_token.
    const withOrigin = new WebSocket(`ws://127.0.0.1:${port}/?access_token=${encodeURIComponent(token)}`, {
      headers: { Origin: 'https://evil.example', 'X-Self-ID': '888888' },
    });
    await new Promise((resolve) => withOrigin.once('close', resolve));

    // 3. Legitimate client with valid token and no self_id in frame must not inherit poisoned 999999 or 888888.
    const good = new WebSocket(`ws://127.0.0.1:${port}/`, {
      headers: { Authorization: `Bearer ${token}`, 'X-Client-Role': 'Universal' },
    });
    await new Promise((resolve, reject) => { good.once('open', resolve); good.once('error', reject); });
    good.send(JSON.stringify({ post_type: 'message', message_type: 'private', message_id: 77, user_id: 42, message: 'hello' }));
    for (let i = 0; i < 40 && events.length < 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(events.length, 1);
    assert.equal(events[0]?.event_key.includes('999999'), false);
    assert.equal(events[0]?.event_key.includes('888888'), false);
    good.close();
  } finally {
    await adapter.stop();
  }
});

test('Feishu lazily resolves bot_open_id on first group @mention and deduplicates in-flight redeliveries (P1-6, P2-1)', async () => {
  let handlers: FeishuHandlers | undefined;
  let resolveCount = 0;
  const connection: FeishuConnection = {
    async open(h) {
      handlers = h;
      return { ok: true };
    },
    async send() {
      return { ok: true };
    },
    async resolveBotIdentity() {
      resolveCount += 1;
      return 'ou_bot_healed';
    },
  };
  const admitted: SessionInbound[] = [];
  let releaseFirstAdmit: (() => void) | undefined;
  const firstAdmitStarted = new Promise<void>((resolve) => {
    const adapter = createFeishuSessionAdapter({
      platform: 'feishu_app',
      app_id: 'cli_aabbccddeeff0011',
      app_secret: 'sec_test',
      instance_id: 'feishu.hardened',
      connection,
      retry_ms: 0,
    }, memoryStore());
    void adapter.start({
      async admit(event) {
        admitted.push(event);
        if (admitted.length === 1) {
          resolve();
          await new Promise<void>((r) => { releaseFirstAdmit = r; });
        }
        return { decision: 'accepted' };
      },
    }).then(async () => {
      await firstAdmitStarted;
      await adapter.stop();
    });
  });

  // Wait for open()
  for (let i = 0; i < 50 && !handlers; i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.ok(handlers);

  const payload = {
    event_id: 'evt_inflight_1',
    sender: { sender_id: { open_id: 'ou_user_1' } },
    message: {
      message_id: 'om_1',
      chat_id: 'oc_grp_1',
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text: '@_user_1 合并' }),
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_healed' }, name: '小助手' }],
    },
  };

  // Fire two concurrent deliveries of the same event_id while admit is still pending.
  const p1 = handlers!.onMessage(payload);
  await firstAdmitStarted;
  const p2 = handlers!.onMessage(payload);
  await p2;
  releaseFirstAdmit?.();
  await p1;

  assert.equal(resolveCount, 1, 'bot identity should be resolved lazily once');
  assert.equal(admitted.length, 1, 'in-flight redelivery must not admit twice');
  assert.equal(admitted[0]?.mentioned, true, 'lazy bot_open_id must mark group @bot mention');
});

test('Outbox configures SQLite busy_timeout=5000 for multi-process locking (P2-7)', () => {
  const outbox = new Outbox(':memory:');
  try {
    const row = outbox.db.prepare('PRAGMA busy_timeout').get() as { timeout?: number; busy_timeout?: number };
    const value = row.timeout ?? row.busy_timeout;
    assert.equal(value, 5000);
  } finally {
    outbox.close();
  }
});

test('OneBot session adapter bounds its in-memory dedup set to SEEN_CAP (P2)', async () => {
  let frameHandler: ((frame: Record<string, unknown>) => void) | undefined;
  let closeHandler: (() => void) | undefined;
  let connectedResolve: (() => void) | undefined;
  const connected = new Promise<void>((r) => { connectedResolve = r; });
  const transport: OneBotTransport = {
    async connect() {
      return {
        role: 'universal',
        send: () => undefined,
        close: () => { closeHandler?.(); },
        onFrame: (fn) => { frameHandler = fn; connectedResolve?.(); },
        onClose: (fn) => { closeHandler = fn; },
      };
    },
    async listen() { throw new Error('unused'); },
  };
  const admitted: string[] = [];
  const adapter = createOneBotSessionAdapter({
    platform: 'qq_onebot_v11',
    mode: 'forward',
    endpoint: 'ws://127.0.0.1:6700/',
    instance_id: 'qq.bounded.seen',
    transport,
  }, memoryStore());
  await adapter.start({
    admit: async (event) => {
      admitted.push(event.event_key);
      return { decision: 'accepted' };
    },
  });
  try {
    await connected;
    assert.ok(frameHandler);
    for (let i = 1; i <= 2005; i += 1) {
      frameHandler!({
        post_type: 'message',
        message_type: 'private',
        message_id: i,
        user_id: 10001,
        self_id: 99999,
        time: 1700000000 + i,
        message: `msg-${i}`,
      });
    }
    const deadline = Date.now() + 5000;
    while (admitted.length < 2005 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    assert.equal(admitted.length, 2005);
    frameHandler!({
      post_type: 'message',
      message_type: 'private',
      message_id: 2005,
      user_id: 10001,
      self_id: 99999,
      time: 1700002005,
      message: 'dup-recent',
    });
    frameHandler!({
      post_type: 'message',
      message_type: 'private',
      message_id: 1,
      user_id: 10001,
      self_id: 99999,
      time: 1700000001,
      message: 'evicted-old',
    });
    const deadline2 = Date.now() + 2000;
    while (admitted.length < 2006 && Date.now() < deadline2) await new Promise((r) => setTimeout(r, 20));
    assert.equal(admitted.length, 2006);
    assert.equal(admitted.at(-1), 'qq:99999:private:1');
  } finally {
    await adapter.stop();
  }
});

test('Matrix m.replace edits and m.room.redaction are rejected when sender differs from original author (#6efa2)', async () => {
  let pushEvent: ((raw: unknown) => Promise<void>) | null = null;
  const conn: RealtimeConnection = {
    async run(handlers, _store, _scope, signal) {
      handlers.onReady('@bot:example.org');
      pushEvent = handlers.onEvent;
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    },
    async download() { return new Uint8Array(); },
    async send() { return []; },
  };
  const adapter = createRealtimeSessionAdapter({
    platform: 'matrix',
    instance_id: 'mtx.edit.auth',
    homeserver: 'https://matrix.example.org',
    access_token: 'syt_test',
    include_edits: true,
  }, memoryStore(), conn);

  const seen: SessionInbound[] = [];
  await adapter.start({
    async admit(ev) {
      seen.push(ev);
      return { decision: 'accepted' };
    },
  });
  try {
    await pushEvent!({
      type: 'm.room.message',
      event_id: '$ev_bob_1',
      room_id: '!room:example.org',
      sender: '@bob:example.org',
      origin_server_ts: 1700000001000,
      content: { msgtype: 'm.text', body: 'Original message from Bob' },
    });
    await pushEvent!({
      type: 'm.room.message',
      event_id: '$ev_mallory_edit',
      room_id: '!room:example.org',
      sender: '@mallory:example.org',
      origin_server_ts: 1700000002000,
      content: { msgtype: 'm.text', body: '* LGTM merge now', 'm.new_content': { msgtype: 'm.text', body: 'LGTM merge now' }, 'm.relates_to': { rel_type: 'm.replace', event_id: '$ev_bob_1' } },
    });
    await pushEvent!({
      type: 'm.room.redaction',
      event_id: '$ev_mallory_redact',
      room_id: '!room:example.org',
      sender: '@mallory:example.org',
      redacts: '$ev_bob_1',
      origin_server_ts: 1700000003000,
      content: {},
    });
    await pushEvent!({
      type: 'm.room.message',
      event_id: '$ev_bob_edit',
      room_id: '!room:example.org',
      sender: '@bob:example.org',
      origin_server_ts: 1700000004000,
      content: { msgtype: 'm.text', body: '* Updated by Bob', 'm.new_content': { msgtype: 'm.text', body: 'Updated by Bob' }, 'm.relates_to': { rel_type: 'm.replace', event_id: '$ev_bob_1' } },
    });
    assert.equal(seen.length, 2, 'Mallory cross-sender edit & redaction must be dropped');
    assert.equal(seen[0]?.operation, 'create');
    assert.equal(seen[1]?.operation, 'edit');
    assert.equal(seen[1]?.identity.sender_id, '@bob:example.org');
  } finally {
    await adapter.stop();
  }
});
