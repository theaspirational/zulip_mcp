import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McplConnection, method } from '@animalabs/mcpl-core';
import { idToolDefinitions, MessageIds } from '../src/message-ids.ts';
import { withToolClasses } from '../src/tool-classes.ts';
import { toolDefinitions, toolDefinitionsFor } from '../src/tools.ts';
import { realm } from './http-realm.ts';

async function started(t: any, env: Record<string, string>, routes: Parameters<typeof realm>[0] = {}) {
  const zulip = await realm({
    'GET /users/me/subscriptions': { json: { result: 'success', subscriptions: [{ stream_id: 12, name: 'general' }] } },
    'GET /streams': { json: { result: 'success', streams: [{ stream_id: 12, name: 'general' }, { stream_id: 13, name: 'other' }] } },
    'GET /messages': { json: { result: 'success', messages: [], found_newest: true, found_oldest: true } },
    ...routes,
  });
  t.after(() => zulip.close());
  const dir = mkdtempSync(join(tmpdir(), 'opt-in-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../src/index.ts', import.meta.url))], {
    cwd: dir,
    env: { PATH: process.env.PATH, HOME: dir, ZULIP_REALM: zulip.url, ZULIP_EMAIL: 'bot@example.invalid', ZULIP_API_KEY: 'none', ZULIP_STATE_DIR: dir, MCPL_ENABLED: 'false', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const ended = once(child, 'close');
  t.after(async () => { child.stdin.end(); await ended; });
  let log = '';
  child.stderr.on('data', (chunk) => { log += chunk; });
  return { child, ended, zulip, log: () => log, conn: () => McplConnection.fromStreams(child.stdout, child.stdin) };
}

async function toolList(t: any, env: Record<string, string>) {
  const run = await started(t, env);
  const conn = run.conn();
  await conn.sendRequest('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  const { tools } = await conn.sendRequest('tools/list', {}) as { tools: any[] };
  const call = async (name: string, args: Record<string, unknown>) => {
    const answer = await conn.sendRequest('tools/call', { name, arguments: args }) as any;
    return { refused: answer.isError === true, text: answer.content[0].text as string };
  };
  return { ...run, tools, call };
}

test('a config that still sets the retired active-topic hints starts and changes nothing', async (t) => {
  const [plain, old] = await Promise.all([
    toolList(t, {}),
    toolList(t, { ZULIP_ACTIVE_TOPICS: '1', ZULIP_ACTIVE_TOPICS_LIMIT: '6', ZULIP_ACTIVE_TOPICS_TTL_MS: '60000', ZULIP_MOVE_MESSAGES: '1', ZULIP_POLLS: 'true', ZULIP_STREAMS_MODE: 'list' }),
  ]);
  const legacy = JSON.stringify(withToolClasses(idToolDefinitions(toolDefinitions, new MessageIds('alpha', 'legacy'))));
  assert.equal(JSON.stringify(plain.tools), legacy);
  assert.equal(JSON.stringify(old.tools), legacy);
  assert.doesNotMatch(old.log(), /ACTIVE_TOPICS/);
});

test('subscribed mode over plain MCP shows the subscribed streams only', async (t) => {
  const run = await toolList(t, { ZULIP_STREAMS_MODE: 'subscribed', ZULIP_POLLS: '1' });
  assert.deepEqual(run.tools.slice(-3).map((tool) => tool.name), ['send_poll', 'get_poll_results', 'vote_poll']);
  const listed = await run.call('list_streams', {});
  assert.match(listed.text, /general/);
  assert.doesNotMatch(listed.text, /other/);
  assert.equal((await run.call('fetch_history', { channel: 'general' })).refused, false);
  assert.equal((await run.call('fetch_history', { channel: 'other' })).refused, true);
});

test('a mistyped mode stops the server before it asks Zulip for anything', async (t) => {
  const run = await started(t, { ZULIP_STREAMS_MODE: 'subscribd' });
  const [code] = await run.ended;
  assert.notEqual(code, 0);
  assert.match(run.log(), /ZULIP_STREAMS_MODE must be list, subscribed, or public/);
  assert.equal(run.zulip.requests.length, 0);
});

test('only subscribed mode changes a tool: fetch_attachment also takes the message that carries the file', () => {
  const subscribed = toolDefinitionsFor({ subscribed: true });
  assert.deepEqual(subscribed.map((tool) => tool.name), toolDefinitions.map((tool) => tool.name));
  const changed = subscribed.filter((tool, i) => JSON.stringify(tool) !== JSON.stringify(toolDefinitions[i]));
  assert.deepEqual(changed.map((tool) => tool.name), ['fetch_attachment']);
  assert.ok((changed[0].inputSchema.properties as any).message_id);
  assert.equal((toolDefinitions.find((tool) => tool.name === 'fetch_attachment')!.inputSchema.properties as any).message_id, undefined);
});

test('an MCPL host in subscribed mode gets the subscribed streams, through changes and an expired queue', { timeout: 60_000 }, async (t) => {
  const streams = [{ stream_id: 12, name: 'general' }, { stream_id: 13, name: 'other' }];
  const message = (id: number, stream: number) => ({ id: id - 100, type: 'message', flags: ['mentioned'], message: {
    id, stream_id: stream, type: 'stream', display_recipient: streams.find((s) => s.stream_id === stream)!.name, subject: 'topic', content: `text ${id}`,
    sender_id: 9, sender_full_name: 'Human', sender_email: 'human@example.invalid', timestamp: 1700000000,
  } });
  const waiting: unknown[][] = [];
  let given = [streams[0]];
  let expired = false;
  let history: unknown[] = [];
  let queue = 0;
  const run = await started(t, { ZULIP_STREAMS_MODE: 'subscribed', MCPL_ENABLED: 'true', MCPL_BATCH_WINDOW_MS: '5' }, {
    'GET /messages': (r) => ({ json: { result: 'success', messages: r.query.get('narrow')?.includes('12') ? history : [], found_newest: true, found_oldest: true } }),
    'POST /register': () => ({ json: { result: 'success', queue_id: `q${++queue}`, last_event_id: -1, streams, subscriptions: given } }),
    'GET /events': () => {
      if (expired) {
        expired = false;
        return { json: { result: 'error', code: 'BAD_EVENT_QUEUE_ID', msg: 'Bad event queue' }, status: 400 };
      }
      return { json: { result: 'success', events: waiting.shift() ?? [] }, delayMs: 20 };
    },
  });
  const host = run.conn();
  const asked: [string, any][] = [];
  host.on('request', (req) => {
    const params = req.params as any;
    asked.push([req.method, params]);
    if (req.method === method.CHANNELS_INCOMING) host.sendResponse(req.id, { results: params.messages.map((m: any) => ({ messageId: m.messageId, accepted: true })) });
    else if (req.method === method.PUSH_EVENT) host.sendResponse(req.id, { accepted: true });
    else host.sendResponse(req.id, { results: (params.channels ?? params.added ?? []).map((c: any) => ({ id: c.id, accepted: true })) });
  });
  const until = async (what: string, met: () => boolean) => {
    for (let i = 0; i < 1000 && !met(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(met(), `${what}\n${JSON.stringify(asked)}\n${run.log()}`);
  };
  const seen = () => JSON.stringify(asked);
  await host.sendRequest(method.INITIALIZE, { protocolVersion: '2025-03-26', capabilities: { experimental: { mcpl: { version: '0.5', channels: true } } }, clientInfo: { name: 'test', version: '0' } });
  await host.sendRequest(method.FEATURE_SETS_UPDATE, { effectiveCapabilities: [
    'tools', 'pushEvents', 'channels.acknowledge', 'channels.streaming', 'channels.register', 'channels.lifecycle', 'channels.publish', 'channels.incoming', 'channels.typing',
    'contextHooks.beforeInference.inject.beforeUser',
  ] });
  await until('registration', () => asked.some(([name]) => name === method.CHANNELS_REGISTER));
  assert.deepEqual(asked[0][1].channels.map((c: any) => c.id), ['zulip:general']);
  await host.sendRequest(method.CHANNELS_OPEN, { channelId: 'zulip:general', type: 'zulip', address: {} });
  await assert.rejects(host.sendRequest(method.CHANNELS_OPEN, { channelId: 'zulip:other', type: 'zulip', address: {} }));
  waiting.push([message(101, 13), message(102, 12)]);
  await until('the first message', () => seen().includes('text 102'));
  waiting.push([{ id: 3, type: 'subscription', op: 'remove', subscriptions: [streams[0]] }, message(104, 12)]);
  await until('the removal', () => asked.some(([name, p]) => name === method.CHANNELS_CHANGED && p.removed?.includes('zulip:general')));
  waiting.push([{ id: 5, type: 'subscription', op: 'add', subscriptions: [streams[0]] }, message(106, 12)]);
  await until('the return', () => seen().includes('text 106'));
  history = [{ ...message(107, 12).message, flags: ['mentioned'] }];
  expired = true;
  await until('what the expired queue lost', () => queue === 2 && seen().includes('text 107'));
  given = [streams[1]];
  expired = true;
  await until('the new queue', () => queue === 3);
  await until('the other channel', () => asked.some(([name, p]) => name === method.CHANNELS_CHANGED && p.added?.some((c: any) => c.id === 'zulip:other')));
  waiting.push([message(109, 12), message(110, 13)]);
  await until('the other message', () => seen().includes('text 110'));
  for (const hidden of ['text 101', 'text 104', 'text 109']) assert.ok(!seen().includes(hidden), hidden);
  const { channels } = await host.sendRequest(method.CHANNELS_LIST, {}) as any;
  assert.deepEqual(channels.map((c: any) => c.id), ['zulip:other']);
  assert.equal(run.zulip.requests.some((r) => r.method === 'POST' && r.path === '/users/me/subscriptions'), false);
});
