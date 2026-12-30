// Automated regression tests for the DSH mail plugin host half.
// Run with `npm test`. No network or real mailbox is needed: the plugin's
// host files are copied into a temp dir with a stub bridge.py (so the real
// subprocess protocol is exercised), and the credential vault is an in-memory
// Map. Covers settings / default-account / AI tool paths that previously
// relied on one-off validation scripts.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mail-test-'));
for (const name of ['index.js', 'tools.js']) {
  fs.copyFileSync(path.join(root, name), path.join(tmp, name));
}
fs.writeFileSync(path.join(tmp, 'package.json'), '{"type":"module"}\n', 'utf8');
fs.writeFileSync(path.join(tmp, 'bridge.py'), [
  'import json, os, sys',
  'req = json.loads(os.environ.get("MAIL_REQUEST", "{}"))',
  'acc = req.get("account") or {}',
  'out = {"ok": True, "op": req.get("op"), "username": acc.get("username")}',
  'sys.stdout.write(json.dumps(out, ensure_ascii=False))',
  '',
].join('\n'), 'utf8');

const { apply } = await import(pathToFileURL(path.join(tmp, 'index.js')).href);
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function makeCtx() {
  const records = new Map();
  const effects = [];
  const ctx = {
    __records: records,
    credentials: {
      async listRecords() { return [...records.keys()].map(key => ({ key })); },
      async readRecord(key) { return records.get(key); },
      async modifyRecord(key, fn) {
        const next = await fn(records.get(key));
        if (next === null || next === undefined) records.delete(key);
        else records.set(key, next);
      },
      async deleteRecord(key) { records.delete(key); },
    },
    effect(fn) { effects.push(fn); },
    connection: { fetch: { register(spec) { ctx.fetchHandler = spec.fetch; } } },
    tools: { register(tool) { ctx.registeredTools[tool.name] = tool; } },
    registeredTools: {},
  };
  apply(ctx);
  effects.forEach(fn => fn());
  return ctx;
}

async function post(ctx, op, extra = {}) {
  const request = new Request('http://dsh-mail.local/api/dsh-mail', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op, ...extra }),
  });
  const response = await ctx.fetchHandler(request);
  return { status: response.status, data: await response.json() };
}

async function addAccount(ctx, username, name) {
  const r = await post(ctx, 'saveAccount', {
    username, name, authCode: 'FAKE-AUTH-' + username,
    imapHost: 'imap.example.com', smtpHost: 'smtp.example.com',
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.account.id;
}

function assertNoSecret(value, ctx) {
  const text = JSON.stringify(value);
  for (const [key, record] of ctx.__records) {
    if (!String(key).startsWith('mail/')) continue;
    const secret = record && record.payload && record.payload.authCode;
    if (secret) assert.ok(!text.includes(secret), 'response leaked authCode for ' + key);
  }
}

test('settings defaults and partial setSettings preserves defaultAccountId', async () => {
  const ctx = makeCtx();
  const initial = await post(ctx, 'getSettings');
  assert.equal(initial.data.settings.notifyEnabled, true);
  assert.equal(initial.data.settings.notifyInterval, 60);
  assert.equal(initial.data.settings.notifyMode, 'pet');
  assert.equal(initial.data.settings.defaultAccountId, '');
  assert.equal(initial.data.settings.pageSize, 25);

  const id = await addAccount(ctx, 'a@example.com', 'A');
  await post(ctx, 'setDefaultAccount', { id });
  const changed = await post(ctx, 'setSettings', { value: { notifyEnabled: false, notifyInterval: 120 } });
  assert.equal(changed.data.settings.notifyEnabled, false);
  assert.equal(changed.data.settings.notifyInterval, 120);
  assert.equal(changed.data.settings.defaultAccountId, id, 'setSettings must not wipe defaultAccountId');
  assert.equal(changed.data.settings.notifyMode, 'pet');
  assert.equal(changed.data.settings.pageSize, 25, 'partial setSettings must preserve pageSize');
  assertNoSecret(changed.data, ctx);
});

test('pageSize setting is clamped to 5..100', async () => {
  const ctx = makeCtx();
  const low = await post(ctx, 'setSettings', { value: { pageSize: 1 } });
  assert.equal(low.data.settings.pageSize, 5);
  const high = await post(ctx, 'setSettings', { value: { pageSize: 999 } });
  assert.equal(high.data.settings.pageSize, 100);
  const ok = await post(ctx, 'setSettings', { value: { pageSize: 40 } });
  assert.equal(ok.data.settings.pageSize, 40);
  assert.equal((await post(ctx, 'getSettings')).data.settings.pageSize, 40);
});

test('first saved account becomes default; listAccounts marks isDefault', async () => {
  const ctx = makeCtx();
  assert.equal((await post(ctx, 'listAccounts')).data.defaultAccountId, '');
  const first = await addAccount(ctx, 'first@example.com', 'First');
  const second = await addAccount(ctx, 'second@example.com', 'Second');
  const list = await post(ctx, 'listAccounts');
  assert.equal(list.data.defaultAccountId, first);
  assert.equal(list.data.accounts.length, 2);
  assert.equal(list.data.accounts.find(a => a.id === first).isDefault, true);
  assert.equal(list.data.accounts.find(a => a.id === second).isDefault, false);
  assertNoSecret(list.data, ctx);
});

test('setDefaultAccount validates id and switches the default', async () => {
  const ctx = makeCtx();
  const a = await addAccount(ctx, 'a@example.com', 'A');
  const b = await addAccount(ctx, 'b@example.com', 'B');
  assert.equal((await post(ctx, 'setDefaultAccount', {})).status, 400);
  assert.equal((await post(ctx, 'setDefaultAccount', { id: 'acct-missing' })).status, 404);
  assert.equal((await post(ctx, 'setDefaultAccount', { id: b })).data.defaultAccountId, b);
  assert.equal((await post(ctx, 'listAccounts')).data.defaultAccountId, b);
  assertNoSecret((await post(ctx, 'listAccounts')).data, ctx);
});

test('data ops fall back to the default account when id is omitted', async () => {
  const ctx = makeCtx();
  const a = await addAccount(ctx, 'a@example.com', 'A');
  const b = await addAccount(ctx, 'b@example.com', 'B');
  await post(ctx, 'setDefaultAccount', { id: b });

  for (const op of ['listMessages', 'getMessage', 'deleteMessage', 'setMessageSeen', 'getAttachment']) {
    const r = await post(ctx, op, { uid: '1' });
    assert.equal(r.data.ok, true, op + ': ' + JSON.stringify(r.data));
    assert.equal(r.data.username, 'b@example.com', op + ' should use default account B');
    assertNoSecret(r.data, ctx);
  }
  const explicit = await post(ctx, 'listMessages', { id: a });
  assert.equal(explicit.data.username, 'a@example.com', 'explicit id overrides default');

  // Local per-account stores must also be keyed by the default account.
  await post(ctx, 'saveContact', { email: 'friend@example.com', name: 'Friend' });
  assert.ok(ctx.__records.has('mail-contacts/' + b), 'contacts stored under default account');
  assert.equal((await post(ctx, 'listContacts')).data.contacts.length, 1);
  assert.equal((await post(ctx, 'listContacts', { id: a })).data.contacts.length, 0);
});

test('deleting the default account falls back to the remaining first account', async () => {
  const ctx = makeCtx();
  const a = await addAccount(ctx, 'a@example.com', 'A');
  const b = await addAccount(ctx, 'b@example.com', 'B');
  await post(ctx, 'setDefaultAccount', { id: b });
  assert.equal((await post(ctx, 'deleteAccount', { id: b })).status, 200);
  const list = await post(ctx, 'listAccounts');
  assert.equal(list.data.defaultAccountId, a);
  assert.equal(list.data.accounts.length, 1);
  assert.equal((await post(ctx, 'listMessages')).data.username, 'a@example.com');
});

test('mail_query and mail_send tools use the default account without accountId', async () => {
  const ctx = makeCtx();
  const a = await addAccount(ctx, 'a@example.com', 'A');
  const b = await addAccount(ctx, 'b@example.com', 'B');
  await post(ctx, 'setDefaultAccount', { id: b });
  const query = ctx.registeredTools.mail_query;
  const send = ctx.registeredTools.mail_send;
  assert.ok(query && send, 'both AI tools must register');

  // Gate off: no mailbox access at all.
  const disabled = await query.execute({ action: 'list_messages' });
  assert.equal(disabled.status, 'disabled');
  const sendDisabled = await send.execute({ to: 'x@example.com', body: 'hi' });
  assert.equal(sendDisabled.status, 'disabled');

  await post(ctx, 'setSettings', { value: { agentMailAccess: true, agentMailSend: true } });
  const listed = await query.execute({ action: 'list_messages', limit: 5 });
  assert.equal(listed.status, 'ok');
  assert.equal(listed.data.username, 'b@example.com');
  assertNoSecret(listed, ctx);

  const explicit = await query.execute({ action: 'list_messages', accountId: a });
  assert.equal(explicit.data.username, 'a@example.com');

  const sent = await send.execute({ to: 'dest@example.com', subject: 's', body: 'b' });
  assert.equal(sent.status, 'ok');
  assert.ok(ctx.__records.has('mail-outbox/' + b), 'outbox mirror written under default account');
  assertNoSecret(sent, ctx);
});

test('sendMessage rejects oversized attachments before touching the bridge', async () => {
  const ctx = makeCtx();
  await addAccount(ctx, 'a@example.com', 'A');
  const tooBig = 'A'.repeat(35 * 1024 * 1024); // ~26.25 MB decoded, over the 25 MB guard
  const r = await post(ctx, 'sendMessage', {
    to: 'dest@example.com', body: 'hi', attachments: [{ name: 'big.bin', content: tooBig }],
  });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /25 MB/);
});

test('translate chunks long bodies and reports unavailable service cleanly', async () => {
  const ctx = makeCtx();
  const unavailable = await post(ctx, 'translate', { text: 'hello' });
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.data.code, 'TRANSLATION_UNAVAILABLE');

  const seen = [];
  ctx.get = () => ({
    resolve: spec => spec,
    async translate(spec) { seen.push(spec.text); return 'T:' + spec.text; },
  });
  const long = Array.from({ length: 100 }, (_, i) => 'line-' + i + '-' + 'x'.repeat(60)).join('\n');
  const ok = await post(ctx, 'translate', { text: long, targetLanguage: 'zh-CN' });
  assert.equal(ok.status, 200);
  assert.equal(seen.join(''), long, 'chunks must reassemble to the exact original');
  assert.ok(seen.length > 1, 'long body should be split into chunks');
  for (const chunk of seen) assert.ok(chunk.length <= 3500, 'chunk exceeds service limit');
});
