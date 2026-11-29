#!/usr/bin/env node
// nb-im-script/1 example: greets once, then echoes each outbound send back as an inbound message.
import { createInterface } from 'node:readline';

const out = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
let count = 0;

for await (const raw of createInterface({ input: process.stdin })) {
  let line;
  try { line = JSON.parse(raw); } catch { continue; }
  if (line.type === 'hello') {
    out({ type: 'ready', account_id: 'echo-bot' });
    if (!line.cursor) {
      out({
        type: 'message',
        id: 'hello-1',
        chat_id: 'room-1',
        chat_kind: 'group',
        sender_id: 'alice',
        sender_name: 'Alice',
        text: 'Hello from a script channel',
        cursor: 'c1',
      });
    }
  } else if (line.type === 'send') {
    count += 1;
    const msg = line.message ?? {};
    out({ type: 'receipt', id: line.id, status: 'accepted', message_ids: [`out-${count}`] });
    const text = msg.type === 'text' ? msg.text : msg.type === 'text_parts' ? (msg.parts ?? []).join('') : (msg.caption ?? `(${msg.type})`);
    out({
      type: 'message',
      id: `echo-${count}`,
      chat_id: msg.target?.chat_id ?? 'room-1',
      chat_kind: 'group',
      sender_id: 'alice',
      sender_name: 'Alice',
      text: `echo: ${text}`,
      cursor: `c${count + 1}`,
    });
  }
}
