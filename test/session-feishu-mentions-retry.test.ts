import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFeishuSessionAdapter } from '../src/index.ts';
import type { FeishuConnection, FeishuHandlers, FeishuRequest, FeishuResponse, SessionCursorStore, SessionInbound } from '../src/index.ts';

const APP = 'cli_mentions_retry';
const SECRET = 'feishu-test-secret-unused';

function memory(): SessionCursorStore & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    async load(scope) { return values.get(scope); },
    async save(scope, cursor) { values.set(scope, cursor); },
  };
}

function makeConnection(
  script: (request: FeishuRequest, attempt: number) => Promise<FeishuResponse> | FeishuResponse,
  botOpenId = 'ou_bot',
): FeishuConnection & { handlers?: FeishuHandlers; sent: FeishuRequest[] } {
  const sent: FeishuRequest[] = [];
  const api: FeishuConnection & { handlers?: FeishuHandlers; sent: FeishuRequest[] } = {
    sent,
    handlers: undefined,
    async open(handlers: FeishuHandlers, signal: AbortSignal) {
      api.handlers = handlers;
      signal.addEventListener('abort', () => handlers.onDisconnect(), { once: true });
      return { ok: true as const, bot_open_id: botOpenId };
    },
    async send(request: FeishuRequest) {
      sent.push(request);
      return await script(request, sent.length);
    },
  };
  return api;
}

test('Feishu restores @_user_N placeholders in text, post, and captions without losing structured mentions metadata', async () => {
  const link = makeConnection((req) => {
    if (req.op === 'download') return { ok: true, bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47]) };
    return { ok: true, message_id: 'om_out' };
  });
  const events: SessionInbound[] = [];
  const adapter = createFeishuSessionAdapter({
    platform: 'feishu_app',
    instance_id: 'fs.mentions-restore',
    app_id: APP,
    app_secret: SECRET,
    connection: link,
    retry_ms: 0,
  }, memory());
  await adapter.start({
    async admit(event) {
      events.push(event);
      return { decision: 'accepted' };
    },
  });
  try {
    // 1. Plain text with @_user_1 and @_user_10 (descending length prevents @_user_1 prefix corruption on @_user_10)
    await link.handlers?.onMessage({
      event_id: 'e-text-mentions',
      app_id: APP,
      sender: { sender_id: { open_id: 'ou_alice' } },
      message: {
        message_id: 'om_txt_1',
        chat_id: 'oc_dev',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 @_user_10 可以合并，不要提 @_user_99' }),
        mentions: [
          { key: '@_user_1', id: { open_id: 'ou_bot' }, name: '小v' },
          { key: '@_user_10', id: { open_id: 'ou_bob' }, name: '张三' },
        ],
      },
    });

    // 2. Post rich text with @_user_1 in text node AND tag=at missing user_name
    await link.handlers?.onMessage({
      event_id: 'e-post-mentions',
      app_id: APP,
      sender: { sender_id: { open_id: 'ou_alice' } },
      message: {
        message_id: 'om_post_1',
        chat_id: 'oc_dev',
        chat_type: 'group',
        message_type: 'post',
        content: JSON.stringify({
          title: '请 @_user_1 核对',
          content: [
            [{ tag: 'at', user_id: '@_user_1' }, { tag: 'text', text: ' 看看 @_user_2 的反馈' }],
            [{ tag: 'img', image_key: 'img_ok' }],
          ],
        }),
        mentions: [
          { key: '@_user_1', id: { open_id: 'ou_bot' }, name: '小v' },
          { key: '@_user_2', id: { open_id: 'ou_carol' }, name: '李四' },
        ],
      },
    });

    // 3. Media caption with @_user_1
    await link.handlers?.onMessage({
      event_id: 'e-media-caption',
      app_id: APP,
      sender: { sender_id: { open_id: 'ou_alice' } },
      message: {
        message_id: 'om_img_1',
        chat_id: 'oc_dev',
        chat_type: 'group',
        message_type: 'image',
        content: JSON.stringify({ image_key: 'img_ok', caption: '@_user_1 现场截图' }),
        mentions: [
          { key: '@_user_1', id: { open_id: 'ou_bot' }, name: '小v' },
        ],
      },
    });

    assert.equal(events.length, 3);
    assert.deepEqual(events[0]?.payload, { type: 'text', text: '@小v @张三 可以合并，不要提 @_user_99' });
    assert.equal(events[0]?.mentioned, true);
    assert.deepEqual(events[0]?.mention_ids, ['ou_bot', 'ou_bob']);

    assert.equal(events[1]?.mentioned, true);
    assert.deepEqual(events[1]?.mention_ids, ['ou_bot', 'ou_carol']);
    assert.equal(events[1]?.payload.type, 'parts');
    if (events[1]?.payload.type === 'parts') {
      assert.deepEqual(events[1].payload.parts[0], { type: 'text', text: '请 @小v 核对\n@小v 看看 @李四 的反馈' });
      assert.equal(events[1].payload.parts[1]?.type, 'media');
    }

    assert.equal(events[2]?.mentioned, true);
    assert.deepEqual(events[2]?.mention_ids, ['ou_bot']);
    assert.equal(events[2]?.payload.type, 'media');
    if (events[2]?.payload.type === 'media') {
      assert.equal(events[2].payload.caption, '@小v 现场截图');
    }
  } finally {
    await adapter.stop();
  }
});

test('Feishu loadResource retries transient 5xx/429/network failures up to 2 times and does not retry permanent 4xx or too_large', async () => {
  const attemptsByKey = new Map<string, number>();
  const link = makeConnection((req) => {
    if (req.op !== 'download') return { ok: true, message_id: 'om_out' };
    const key = req.resource_key ?? '';
    const n = (attemptsByKey.get(key) ?? 0) + 1;
    attemptsByKey.set(key, n);
    if (key === 'img_503_then_ok') {
      if (n === 1) return { ok: false, http_status: 503 };
      if (n === 2) return { ok: false, http_status: 429 };
      return { ok: true, bytes: Uint8Array.from([1, 2, 3]) };
    }
    if (key === 'img_net_err_then_ok') {
      if (n === 1) throw new Error('ECONNRESET');
      return { ok: true, bytes: Uint8Array.from([4, 5]) };
    }
    if (key === 'img_always_502') {
      return { ok: false, http_status: 502 };
    }
    if (key === 'img_400') {
      return { ok: false, http_status: 400 };
    }
    if (key === 'img_404') {
      return { ok: false, http_status: 404 };
    }
    if (key === 'img_too_large') {
      return { ok: false, too_large: true };
    }
    return { ok: true, bytes: Uint8Array.from([9]) };
  });
  const events: SessionInbound[] = [];
  const adapter = createFeishuSessionAdapter({
    platform: 'feishu_app',
    instance_id: 'fs.retry-download',
    app_id: APP,
    app_secret: SECRET,
    connection: link,
    retry_ms: 0,
  }, memory());
  await adapter.start({
    async admit(event) {
      events.push(event);
      return { decision: 'accepted' };
    },
  });
  try {
    for (const [id, key] of [
      ['e1', 'img_503_then_ok'],
      ['e2', 'img_net_err_then_ok'],
      ['e3', 'img_always_502'],
      ['e4', 'img_400'],
      ['e5', 'img_404'],
      ['e6', 'img_too_large'],
    ] as const) {
      await link.handlers?.onMessage({
        event_id: id,
        app_id: APP,
        sender: { sender_id: { open_id: 'ou_alice' } },
        message: {
          message_id: `om_${id}`,
          chat_id: 'oc_dev',
          chat_type: 'p2p',
          message_type: 'image',
          content: JSON.stringify({ image_key: key }),
        },
      });
    }

    assert.equal(attemptsByKey.get('img_503_then_ok'), 3);
    assert.equal(events[0]?.payload.type, 'media');
    assert.equal(attemptsByKey.get('img_net_err_then_ok'), 2);
    assert.equal(events[1]?.payload.type, 'media');
    assert.equal(attemptsByKey.get('img_always_502'), 3);
    assert.deepEqual(events[2]?.payload, { type: 'media_unavailable', kind: 'image', reason: 'download_failed' });
    assert.equal(attemptsByKey.get('img_400'), 1, '400 must not retry');
    assert.deepEqual(events[3]?.payload, { type: 'media_unavailable', kind: 'image', reason: 'download_failed' });
    assert.equal(attemptsByKey.get('img_404'), 1, '404 must not retry');
    assert.deepEqual(events[4]?.payload, { type: 'media_unavailable', kind: 'image', reason: 'download_failed' });
    assert.equal(attemptsByKey.get('img_too_large'), 1, 'too_large must not retry');
    assert.deepEqual(events[5]?.payload, { type: 'media_unavailable', kind: 'image', reason: 'too_large' });
  } finally {
    await adapter.stop();
  }
});

test('Feishu stop aborts pending download retry backoff promptly without admitting', async () => {
  let calls = 0;
  let admitted = 0;
  const link = makeConnection((req) => {
    if (req.op === 'download') {
      calls += 1;
      return { ok: false, http_status: 503 };
    }
    return { ok: true, message_id: 'om_out' };
  });
  const adapter = createFeishuSessionAdapter({
    platform: 'feishu_app',
    instance_id: 'fs.retry-abort',
    app_id: APP,
    app_secret: SECRET,
    connection: link,
    retry_ms: 1000,
  }, memory());
  await adapter.start({
    async admit() {
      admitted += 1;
      return { decision: 'accepted' };
    },
  });
  const pending = link.handlers?.onMessage({
    event_id: 'e-abort-backoff',
    app_id: APP,
    sender: { sender_id: { open_id: 'ou_alice' } },
    message: {
      message_id: 'om_abort_1',
      chat_id: 'oc_dev',
      chat_type: 'p2p',
      message_type: 'image',
      content: JSON.stringify({ image_key: 'img_backoff' }),
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, 1);
  const stopStarted = Date.now();
  await adapter.stop();
  await pending;
  assert.ok(Date.now() - stopStarted < 200, 'stop() must abort retry sleep immediately');
  assert.equal(admitted, 0);
});
