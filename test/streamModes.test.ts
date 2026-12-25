import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { streamKey } from '../src/channel-key.ts';
import { FiltersPlane } from '../src/filters.ts';
import { ZulipEventLoop } from '../src/platforms/zulip-events.ts';
import { StreamDirectory } from '../src/stream-directory.ts';
import { StreamReadGate } from '../src/stream-read-gate.ts';
import { parseStreamsMode, Subscriptions } from '../src/subscriptions.ts';
import { deferred, liveServer, rawMessage, rawPoll, STREAMS, turn } from './live-server.ts';
import { standInApi } from './zulip-stand-in.ts';

const SUBSCRIBED = { ZULIP_STREAMS_MODE: 'subscribed' };
const GENERAL = streamKey(12);
const OTHER = streamKey(13);
const POLICY = /subscribed-stream policy/;
const scoped = (t: any, options: Parameters<typeof liveServer>[1] = {}) => liveServer(t, { ...options, env: { ...SUBSCRIBED, ...options.env } });
const call = async (f: Awaited<ReturnType<typeof liveServer>>, name: string, args: Record<string, unknown> = {}) => {
  const result = await (f.server as any).callTool(name, args);
  return { refused: result.isError === true, text: result.content.map((c: any) => c.text).join('\n') as string };
};
const request = async (f: Awaited<ReturnType<typeof liveServer>>, method: string, params: Record<string, unknown> = {}) => {
  let answer: any;
  await (f.server as any).handleRequest({
    isClosed: false,
    sendResponse: (_id: unknown, result: unknown) => { answer = result; },
    sendError: (_id: unknown, code: number, message: string) => { answer = { error: { code, message } }; },
  }, { id: 1, method, params });
  return answer;
};

function gateOn(ids = [12, 13], env: NodeJS.ProcessEnv = {}) {
  const filters = new FiltersPlane('/unused', { ...SUBSCRIBED, ...env });
  const directory = new StreamDirectory();
  directory.list(STREAMS);
  const gate = new StreamReadGate(filters, directory);
  gate.subscriptions.adopt(ids);
  return { gate, filters, directory, set: (next: number[]) => gate.subscriptions.adopt(next) };
}

test('the mode is list, subscribed or public, and anything else stops the start', () => {
  assert.equal(parseStreamsMode(undefined), 'list');
  for (const mode of ['list', 'subscribed', 'public'] as const) assert.equal(parseStreamsMode(mode), mode);
  for (const wrong of ['', 'all', 'Subscribed', ' list']) assert.throws(() => parseStreamsMode(wrong), /ZULIP_STREAMS_MODE must be/);
});

test('public ignores the stream allowlist and keeps mutes; subscribed needs subscription, allowlist and no mute', () => {
  const list = new FiltersPlane('/unused', { ZULIP_STREAMS: 'general' });
  assert.deepEqual([list.streamAllowed('general'), list.streamAllowed('other')], [true, false]);
  const open = new FiltersPlane('/unused', { ZULIP_STREAMS_MODE: 'public', ZULIP_STREAMS: 'general', ZULIP_MUTED_STREAMS: 'other' });
  assert.deepEqual([open.streamAllowed('other'), open.streamMuted('other')], [true, true]);
  const sub = new FiltersPlane('/unused', { ...SUBSCRIBED, ZULIP_STREAMS: 'general,muted', ZULIP_MUTED_STREAMS: 'muted' });
  assert.equal(sub.streamAllowed('general', 12), false, 'nothing is known yet');
  sub.subscriptions.adopt([12, 13, 14]);
  assert.equal(sub.streamAllowed('general', 12), true);
  assert.equal(sub.streamAllowed('general'), false, 'a name without an id proves nothing');
  assert.equal(sub.streamAllowed('other', 13), false);
  assert.deepEqual([sub.streamGiven('muted', 14), sub.streamAllowed('muted', 14)], [true, false]);
});

test('subscriptions are closed until read, follow only the bot\'s own events and refuse a malformed list', async () => {
  const s = new Subscriptions('subscribed');
  assert.deepEqual([s.known, s.has(12)], [false, false]);
  s.apply({ op: 'add', subscriptions: [{ stream_id: 12 }] }, 1);
  assert.deepEqual([s.known, s.has(12)], [false, false], 'an event before the list grants nothing');
  assert.equal(s.adopt([{ stream_id: 12 }, { name: 'no id' }]), false);
  assert.equal(s.adopt(undefined), false);
  assert.equal(s.known, false);
  assert.equal(s.adopt([{ stream_id: 12 }]), true);
  s.apply({ op: 'peer_add', user_id: 2, stream_ids: [13] }, 1);
  s.apply({ op: 'peer_add', user_ids: [1], stream_ids: [13] }, null);
  s.apply({ op: 'update', subscriptions: [{ stream_id: 13 }] }, 1);
  assert.equal(s.has(13), false);
  s.apply({ op: 'peer_add', user_ids: [1, 2], stream_ids: [13] }, 1);
  assert.equal(s.has(13), true);
  s.apply({ op: 'peer_remove', user_id: 2, stream_id: 13 }, 1);
  assert.equal(s.has(13), true);
  s.apply({ op: 'remove', subscriptions: [{ stream_id: 13 }] }, 1);
  assert.equal(s.has(13), false);
  s.invalidate();
  assert.equal(s.has(12), false);
});

test('a subscription change during a read of the list makes it be read again', async () => {
  const s = new Subscriptions('subscribed');
  s.adopt([12, 13]);
  let reads = 0;
  assert.equal(await s.load(async () => {
    if (reads++ > 0) return [12];
    s.apply({ op: 'remove', stream_ids: [13] }, 1);
    return [12, 13];
  }), true);
  assert.deepEqual([reads, s.ids()], [2, [12]]);
  assert.equal(await s.load(async () => { s.apply({ op: 'remove', stream_ids: [12] }, 1); return [12]; }), false);
  assert.equal(s.has(12), false);
});

test('the gate pins names to ids, asks for no public stream and drops what it may not show', async () => {
  const { gate } = gateOn([12]);
  const { api, calls } = standInApi({
    'GET /messages': { result: 'success', messages: [rawMessage(7), rawMessage(8, 13), { id: 9, type: 'private' }, { id: 10, type: 'stream' }] },
    'GET /streams': { result: 'success', streams: STREAMS },
    'GET /messages/:id': (_p: unknown, c: any) => ({ result: 'success', message: rawMessage(c.id, c.id === 8 ? 13 : 12) }),
    'GET /streams/:id': { result: 'success', stream: {} },
    'GET /users/me/:id/topics': { result: 'success', topics: [] },
    'GET /get_stream_id': { result: 'success', stream_id: 12 },
    'GET /attachments': { result: 'success', attachments: [] },
  });
  const read = (path: string, params?: Record<string, unknown>) => gate.run(() => gate.api(api).request<any>('GET', path, 'reading', params));
  const { messages } = await read('/messages', { narrow: [['stream', 'general'], ['topic', 'x']] });
  assert.deepEqual(messages.map((m: any) => m.id), [7, 9]);
  assert.deepEqual(calls[0].params.narrow, [{ operator: 'stream', operand: 12 }, ['topic', 'x']]);
  assert.deepEqual((await read('/streams', { include_public: true })).streams, [STREAMS[0]]);
  assert.deepEqual(calls[1].params, { include_public: false, include_subscribed: true });
  await read('/messages/7');
  await read('/users/me/12/topics');
  await read('/get_stream_id', { stream: 'general' });
  await assert.rejects(read('/messages/8'), POLICY);
  const asked = calls.length;
  await assert.rejects(read('/messages', { narrow: [['stream', 'other']] }), POLICY);
  await assert.rejects(read('/messages', { narrow: [{ operator: 'channel', operand: 13 }] }), POLICY);
  await assert.rejects(read('/users/me/13/topics'), POLICY);
  await assert.rejects(read('/streams/13'), POLICY);
  await assert.rejects(read('/get_stream_id', { stream: 'other' }), POLICY);
  await assert.rejects(read('/attachments'), /unclassified read/);
  assert.equal(calls.length, asked, 'a refused read never reaches Zulip');
});

test('a stream taken away and given back invalidates reads under way, outer scopes and kept stamps, and no others', async () => {
  const { gate, set } = gateOn();
  const answer = deferred<unknown>();
  const { api } = standInApi({ 'GET /messages/:id': () => answer.promise });
  const reading = gate.run(() => gate.api(api).request('GET', '/messages/7', 'reading'));
  const held = deferred();
  const outer = gate.run(async () => {
    await gate.run(async () => gate.assert(12));
    await held.promise;
  });
  const unrelated = gate.run(async () => { gate.assert(13); await held.promise; return 'kept'; });
  await turn();
  const stamp = gate.stampOf([12]);
  const other = gate.stampOf([13]);
  set([13]);
  set([12, 13]);
  answer.resolve({ result: 'success', message: rawMessage(7) });
  held.resolve();
  await assert.rejects(reading, /revoked snapshot/);
  await assert.rejects(outer, /revoked snapshot/);
  assert.equal(await unrelated, 'kept');
  assert.deepEqual([gate.holds(stamp), gate.holds(other), gate.holds(gate.stampOf([12]))], [false, true, true]);
});

test('subscriptions in doubt refuse reads without counting as taken away', () => {
  const { gate, filters } = gateOn();
  const before = gate.checkpoint();
  gate.subscriptions.invalidate();
  assert.deepEqual([gate.allowed(12), gate.withdrawn(12), gate.survives(12, before)], [false, false, true]);
  gate.subscriptions.adopt([12]);
  assert.deepEqual([gate.allowed(12), gate.fresh(12, before), gate.survives(12, before)], [true, true, true]);
  assert.deepEqual([gate.withdrawn(13), gate.survives(13, before)], [true, false]);
  (filters as any).effective = { mutedStreams: ['general'] };
  gate.policyChanged();
  assert.deepEqual([gate.allowed(12), gate.withdrawn(12)], [false, false], 'a muted stream is still the agent\'s to unmute');
});

test('the event queue asks for public streams except in subscribed mode, where it follows subscriptions in order', async () => {
  for (const membership of [false, true]) {
    const seen: string[] = [];
    const { api, calls } = standInApi({
      'POST /register': { result: 'success', queue_id: 'q', last_event_id: -1, subscriptions: [STREAMS[0]] },
      'GET /events': () => {
        if (seen.includes('9')) { loop.stop(); return { result: 'success', events: [] }; }
        return { result: 'success', events: [
          { id: 1, type: 'message', message: rawMessage(8) },
          { id: 2, type: 'subscription', op: 'remove', subscriptions: [STREAMS[0]] },
          { id: 3, type: 'message', message: rawMessage(9) },
        ] };
      },
    });
    const loop: ZulipEventLoop = new ZulipEventLoop(membership ? { membership: {
      beforeRegister: () => { seen.push('closed'); },
      lost: () => { seen.push('lost'); },
      registered: async (subscriptions: any) => { await turn(); seen.push(`given ${subscriptions[0].stream_id}`); },
      onEvent: (event) => { seen.push(String(event.op)); },
    } } : {});
    await loop.start(api, (_name, m) => { seen.push(String(m.id)); });
    assert.equal(calls[0].params.all_public_streams, !membership);
    assert.equal((calls[0].params.event_types as string[]).includes('subscription'), membership);
    assert.deepEqual(seen, membership ? ['closed', 'given 12', '8', 'remove', '9'] : ['8', '9']);
  }
});

test('a queue whose subscriptions cannot be read delivers nothing and is registered again', async (t) => {
  t.mock.method(console, 'error', () => {});
  let tries = 0;
  const seen: number[] = [];
  const { api, calls } = standInApi({
    'POST /register': { result: 'success', queue_id: 'q', last_event_id: -1 },
    'GET /events': () => {
      if (seen.length > 0) { loop.stop(); return { result: 'success', events: [] }; }
      return { result: 'success', events: [{ id: 1, type: 'message', message: rawMessage(8) }] };
    },
  });
  const loop: ZulipEventLoop = new ZulipEventLoop({ sleep: async () => {}, membership: {
    beforeRegister: () => {},
    lost: () => {},
    registered: async () => { if (++tries < 3) throw new Error('no list'); },
    onEvent: () => {},
  } });
  await loop.start(api, (_name, m) => { seen.push(m.id); });
  assert.equal(calls.filter((c) => c.path === '/register').length, 3);
  assert.deepEqual(seen, [8]);
});

test('subscriptions are in doubt from the first failed poll until they are read again', async (t) => {
  t.mock.method(console, 'error', () => {});
  const seen: string[] = [];
  const answers = [
    { result: 'success', events: [{ id: 1, type: 'message', message: rawMessage(8) }] },
    { result: 'error', msg: 'Bad gateway' },
    { result: 'success' },
    { result: 'success', events: [{ id: 2, type: 'message', message: rawMessage(9) }] },
    { result: 'success', events: [{ id: 2, type: 'message', message: rawMessage(9) }] },
  ];
  const { api } = standInApi({
    'POST /register': { result: 'success', queue_id: 'q', last_event_id: -1, subscriptions: STREAMS },
    'GET /events': () => {
      if (answers.length === 0) { loop.stop(); return { result: 'success', events: [] }; }
      return answers.shift();
    },
  });
  let reads = 0;
  const loop: ZulipEventLoop = new ZulipEventLoop({ sleep: async () => {}, membership: {
    beforeRegister: () => { seen.push('closed'); },
    lost: () => { seen.push('lost'); },
    registered: async (list) => {
      seen.push(list === undefined ? 'read again' : 'given');
      if (list === undefined && reads++ === 0) throw new Error('no list');
    },
    onEvent: () => {},
  } });
  await loop.start(api, (_name, m) => { seen.push(String(m.id)); });
  assert.deepEqual(seen, ['closed', 'given', '8', 'lost', 'read again', 'read again', '9']);
});

test('a loss reported while the subscriptions are read again is not forgotten', async (t) => {
  t.mock.method(console, 'error', () => {});
  const seen: string[] = [];
  let polls = 0;
  const { api } = standInApi({
    'POST /register': { result: 'success', queue_id: 'q', last_event_id: -1, subscriptions: STREAMS },
    'GET /events': () => {
      if (++polls === 5) loop.stop();
      else if (seen.length === 1) loop.loseMembership();
      return { result: 'success', events: [] };
    },
  });
  const loop: ZulipEventLoop = new ZulipEventLoop({ sleep: async () => {}, membership: {
    beforeRegister: () => {},
    lost: () => { seen.push('lost'); },
    registered: async (list) => {
      seen.push(list === undefined ? 'read' : 'given');
      if (seen.length === 3) loop.loseMembership();
    },
    onEvent: () => {},
  } });
  await loop.start(api, () => {});
  assert.deepEqual(seen, ['given', 'lost', 'read', 'lost', 'read']);
});

test('tools, resources, filters and channel lists all follow the same policy', async (t) => {
  const f = await scoped(t, { env: { ZULIP_MUTED_STREAMS: 'other' }, stateDir: undefined });
  f.setHistory([rawMessage(78), rawMessage(79, 13)]);
  f.unsubscribe(13);
  await f.lanes.quiet();
  assert.match((await call(f, 'fetch_history', { channel: 'general' })).text, /alpha:78/);
  for (const [name, args] of [
    ['fetch_history', { channel: 'other' }], ['fetch_history', { channel: 'zulip:other' }], ['get_stream_topics', { stream: 'other' }],
    ['get_channel_history', { channel: 'other' }], ['mute_channel', { channel: 'other' }], ['unmute_channel', { channel: 'other' }],
    ['set_reaction_visibility', { channel: 'other', visible: true }], ['filters_update', { addStreams: ['other'] }], ['channel_missed', { channel: 'other' }],
  ] as const) {
    const result = await call(f, name, args);
    assert.ok(result.refused, `${name} ${JSON.stringify(args)} was answered: ${result.text}`);
    assert.match(result.text, POLICY, name);
  }
  for (const name of ['list_streams', 'filters_get', 'refresh_channels', 'get_monitored_channels', 'get_unread_messages']) {
    const result = await call(f, name, name === 'list_streams' ? { verbose: true } : {});
    assert.equal(result.refused, false, `${name}: ${result.text}`);
    assert.doesNotMatch(result.text, /other/, name);
  }
  f.setCurrent(rawMessage(79, 13));
  assert.match((await call(f, 'fetch_around', { message_id: 'alpha:79' })).text, POLICY);
  assert.match((await call(f, 'get_poll_results', { message_id: 'alpha:79' })).text, POLICY);
  assert.match((await call(f, 'send_message', { reply_to: 'alpha:79', content: 'hello' })).text, POLICY);
  const { channels } = await request(f, 'channels/list');
  assert.deepEqual(channels.map((c: any) => c.id), ['zulip:general']);
  assert.equal(f.calls.filter((c) => c.method === 'POST' && c.path === '/messages').length, 0);
});

test('filters_get says which streams the agent was given, and names a mode only when one is set', async (t) => {
  const f = await scoped(t, { env: { ZULIP_STREAMS: 'general,other,absent' } });
  f.unsubscribe(13);
  const shown = JSON.parse((await call(f, 'filters_get')).text);
  assert.deepEqual(shown.streams, ['general']);
  assert.equal(shown.streamsMode, 'subscribed');
  assert.deepEqual(shown.subscriptions, { mode: 'subscribed', known: true, streams: [{ id: 12, name: 'general' }] });
  assert.deepEqual(shown.effectiveSubscribedStreams, [{ id: 12, name: 'general' }]);
  const open = JSON.parse((await call(await liveServer(t, { env: { ZULIP_STREAMS_MODE: 'public', ZULIP_STREAMS: 'general' } }), 'filters_get')).text);
  assert.deepEqual([open.streamsMode, open.streams, 'subscriptions' in open], ['public', null, false]);
  const plain = JSON.parse((await call(await liveServer(t), 'filters_get')).text);
  assert.deepEqual(['streamsMode' in plain, 'subscriptions' in plain], [false, false]);
});

test('public mode delivers streams the allowlist leaves out, except muted ones', async (t) => {
  const f = await liveServer(t, { env: { ZULIP_STREAMS_MODE: 'public', ZULIP_STREAMS: 'general' } });
  f.message(rawMessage(80, 13));
  await f.flush();
  f.filters.update((v) => ({ ...v, mutedStreams: ['other'] }));
  f.message(rawMessage(81, 13));
  f.message(rawMessage(82, 12));
  await f.flush();
  assert.deepEqual(f.incoming.map((m) => m.messageId), ['alpha:80', 'alpha:82']);
});

test('taking a stream away withdraws its channel from the host, its state and its cached messages', async (t) => {
  const f = await scoped(t);
  f.message(rawMessage(78));
  await f.flush();
  assert.equal(f.server.delivery.watermark(GENERAL), 78);
  assert.ok(f.server.channelManager.hintsOf(GENERAL));
  assert.ok(f.adapter.whereSeen('78'));
  f.unsubscribe(12);
  assert.equal(f.adapter.whereSeen('78'), null);
  assert.deepEqual((await request(f, 'channels/list')).channels.map((c: any) => c.id), ['zulip:other'], 'before the host has let go of it');
  await f.flush();
  assert.equal(f.server.delivery.watermark(GENERAL), undefined);
  assert.equal(f.server.channelManager.hintsOf(GENERAL), undefined);
  assert.deepEqual(f.changed.at(-1).removed, ['zulip:general']);
  assert.deepEqual((await request(f, 'channels/list')).channels.map((c: any) => c.id), ['zulip:other']);
  f.message(rawMessage(79));
  await f.flush();
  f.subscribe(12);
  await f.flush();
  assert.deepEqual(f.changed.at(-1).added.map((c: any) => c.id), ['zulip:general']);
  f.server.channelManager.markOpen('zulip:general');
  f.message(rawMessage(80));
  await f.flush();
  assert.equal(f.incoming.at(-1).messageId, 'alpha:80');
  const shown = [...f.incoming.map((m) => m.messageId), ...f.pushed.map((p) => p.eventId)];
  assert.ok(!shown.join().includes('79'), shown.join());
});

test('a withdrawal closes at once, its cleaning waits the channel\'s turn, and giving the stream back revives nothing', async (t) => {
  const f = await scoped(t);
  f.message(rawMessage(76));
  await f.flush();
  const release = await f.hold(12);
  f.vote();
  f.message(rawMessage(78));
  f.unsubscribe(12);
  assert.equal(f.gate.allowed(12), false);
  assert.equal(f.server.delivery.watermark(GENERAL), 76, 'the purge waits for the read that has the channel');
  f.message(rawMessage(80, 13));
  await turn();
  await f.server.channelManager.flush();
  assert.deepEqual(f.incoming.map((m) => m.messageId), ['alpha:76', 'alpha:80']);
  f.subscribe(12);
  release();
  await f.flush();
  assert.equal(f.server.delivery.watermark(GENERAL), undefined);
  assert.equal(f.server.channelManager.hintsOf(GENERAL), undefined);
  assert.deepEqual([f.incoming.length, f.pushed.length], [2, 0]);
});

test('messages, votes, reactions and changes from before a withdrawal stay unseen; those after it arrive', async (t) => {
  const f = await scoped(t);
  f.filters.update((v) => ({ ...v, reactionChannels: ['zulip:other'] }));
  f.message(rawMessage(90, 13));
  await f.flush();
  f.incoming.length = 0;
  const release = await f.hold(13);
  const reaction = (id = 90) => f.hooks[3]({ op: 'add', message_id: id, emoji_name: 'thumbs_up', emoji_code: '1f44d', reaction_type: 'unicode_emoji', user_id: 9 });
  const edit = (id = 90) => f.hooks[4]({ kind: 'edit', messageId: id, messageIds: [id], actorId: 9, content: 'changed', origContent: null, origTopic: null, flags: [], topic: null, newStreamId: null, streamId: 13, editedAt: 1700000001 });
  f.message(rawMessage(91, 13));
  reaction();
  edit();
  f.unsubscribe(13);
  f.subscribe(13);
  release();
  await f.flush();
  assert.deepEqual([f.incoming, f.pushed], [[], []]);
  f.server.channelManager.markOpen('zulip:other');
  f.message(rawMessage(92, 13));
  await f.flush();
  reaction(92);
  edit(92);
  await f.flush();
  assert.deepEqual(f.incoming.map((m) => m.metadata.reaction ? 'reaction' : m.metadata.change ?? m.messageId), ['alpha:92', 'reaction', 'edit']);
});

test('a vote whose poll is being read when the stream is taken away is dropped', async (t) => {
  let reading = deferred<unknown>();
  let slow = false;
  const f = await scoped(t, { routes: { 'GET /messages/:id': () => (slow ? reading.promise : { result: 'success', message: rawPoll() }) } });
  slow = true;
  f.vote();
  await turn();
  assert.equal(f.reads('/messages/77'), 1);
  f.unsubscribe(12);
  f.subscribe(12);
  reading.resolve({ result: 'success', message: rawPoll() });
  await f.flush();
  assert.deepEqual([f.incoming, f.pushed], [[], []]);
});

test('an acceptance that comes after the withdrawal does not bring the cursor back', async (t) => {
  const f = await scoped(t);
  const accepted = deferred<unknown>();
  f.answerIncoming(() => accepted.promise as Promise<any>);
  f.message(rawMessage(78));
  await f.lanes.quiet();
  const flushing = f.server.channelManager.flush();
  await turn();
  f.unsubscribe(12);
  await f.lanes.quiet();
  f.subscribe(12);
  accepted.resolve({ results: [{ messageId: 'alpha:78', accepted: true }] });
  await flushing;
  await f.lanes.quiet();
  assert.equal(f.server.delivery.watermark(GENERAL), undefined);
});

test('a message waiting in the batch is not sent once its stream was taken away, even if given back before the cleaning', async (t) => {
  const f = await scoped(t);
  f.message(rawMessage(78));
  f.message(rawMessage(79, 13));
  await f.lanes.quiet();
  assert.deepEqual(f.incoming, []);
  f.unsubscribe(12);
  f.subscribe(12);
  await f.server.channelManager.flush();
  assert.deepEqual(f.incoming.map((m) => m.messageId), ['alpha:79']);
});

test('one channel\'s withdrawal does not touch another\'s state', async (t) => {
  const f = await scoped(t);
  f.message(rawMessage(78));
  f.message(rawMessage(79, 13));
  await f.flush();
  const release = await f.hold(13);
  f.unsubscribe(12);
  await turn();
  await turn();
  assert.equal(f.server.delivery.watermark(GENERAL), undefined);
  assert.equal(f.server.delivery.watermark(OTHER), 79);
  release();
  await f.flush();
  assert.equal(f.server.delivery.watermark(OTHER), 79);
  assert.ok(f.adapter.whereSeen('79'));
});

test('subscriptions in doubt hold messages back and deliver them once they are known again', async (t) => {
  const f = await scoped(t);
  f.message(rawMessage(76));
  await f.flush();
  const release = await f.hold(12);
  f.message(rawMessage(78));
  f.loop.options.membership.beforeRegister();
  assert.equal(f.adapter.whereSeen('76'), null);
  release();
  await f.flush();
  assert.deepEqual(f.incoming.map((m) => m.messageId), ['alpha:76']);
  assert.equal(f.server.delivery.watermark(GENERAL), 76, 'doubt purges nothing');
  assert.match((await call(f, 'fetch_history', { channel: 'general' })).text, POLICY);
  f.setHistory([rawMessage(78)]);
  await f.loop.options.membership.registered(STREAMS);
  f.message(rawMessage(80));
  for (let i = 0; i < 5; i++) await f.flush();
  assert.match(JSON.stringify(f.incoming.slice(1)), /alpha:78/);
  assert.ok(f.incoming.some((m) => m.messageId === 'alpha:80'));
});

test('a registration without a subscription list reads one, and a failed read leaves everything closed', async (t) => {
  let list: unknown = { result: 'success', subscriptions: [STREAMS[1], { stream_id: 14, name: 'private-one' }] };
  const f = await scoped(t, { routes: { 'GET /users/me/subscriptions': () => list } });
  const { beforeRegister, registered } = f.loop.options.membership;
  beforeRegister();
  await registered(undefined);
  assert.deepEqual([f.gate.allowed(12), f.gate.allowed(13), f.gate.allowed(14)], [false, true, true]);
  assert.equal(f.directory.nameOf(14), 'private-one');
  list = { result: 'error', msg: 'no' };
  beforeRegister();
  await assert.rejects(registered(undefined));
  assert.deepEqual([f.gate.known, f.gate.allowed(13)], [false, false]);
});

test('a message moved to a stream the agent was not given disappears without naming where it went', async (t) => {
  const f = await scoped(t);
  f.message(rawMessage(78, 12, { content: '@**Bot** hello', flags: ['mentioned'] }), ['mentioned']);
  await f.flush();
  f.unsubscribe(13);
  await f.flush();
  f.setCurrent(rawMessage(78, 13, { subject: 'secret plans' }));
  const from = f.incoming.length;
  f.hooks[4]({ kind: 'edit', messageId: 78, messageIds: [78], actorId: 9, content: null, origContent: null, origTopic: 'topic', flags: [], topic: 'secret plans', newStreamId: 13, streamId: 12, editedAt: 1700000001 });
  await f.flush();
  const told = JSON.stringify([f.incoming.slice(from), f.pushed]);
  assert.match(told, /no longer visible/);
  assert.doesNotMatch(told, /secret plans|other/);
});

test('moving messages is refused before anything is written unless both streams were given', async (t) => {
  const f = await scoped(t);
  f.unsubscribe(13);
  await f.lanes.quiet();
  assert.match((await call(f, 'move_messages', { message_id: 'alpha:77', stream: 'other', scope: 'all' })).text, POLICY);
  f.setCurrent(rawMessage(77, 13));
  assert.match((await call(f, 'move_messages', { message_id: 'alpha:77', topic: 'new', scope: 'all' })).text, POLICY);
  assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, 0);
  f.setCurrent(rawMessage(77, 12));
  const moved = await call(f, 'move_messages', { message_id: 'alpha:77', topic: 'new', scope: 'all' });
  assert.equal(moved.refused, false, moved.text);
});

test('opening a channel never subscribes the bot, and a stream not given cannot be opened, published to or acknowledged', async (t) => {
  const f = await scoped(t);
  f.unsubscribe(13);
  await f.lanes.quiet();
  await f.adapter.ensureSubscribed(GENERAL);
  await assert.rejects(f.adapter.ensureSubscribed(OTHER), POLICY);
  await assert.rejects(f.adapter.publish(OTHER, undefined, [{ type: 'text', text: 'hello' }], { threadId: 'topic' }), POLICY);
  await assert.rejects(f.adapter.publish({ streamName: 'other' }, undefined, [{ type: 'text', text: 'hello' }], { threadId: 'topic' }), POLICY);
  await assert.rejects(f.adapter.acknowledge(OTHER, '79'), POLICY);
  await f.adapter.sendTyping(OTHER, 'topic', 'start');
  assert.deepEqual(f.calls.filter((c) => c.method !== 'GET'), []);
});

test('a publish does not reuse routing learnt before the stream was taken away', async (t) => {
  const f = await scoped(t);
  const read = f.gate.stampOf([12]);
  f.unsubscribe(12);
  f.subscribe(12);
  await assert.rejects(f.adapter.publish(GENERAL, undefined, [{ type: 'text', text: 'hello' }], { threadId: 'old', read }), POLICY);
  assert.deepEqual(f.calls.filter((c) => c.method !== 'GET'), []);
  await f.adapter.publish(GENERAL, undefined, [{ type: 'text', text: 'hello' }], { threadId: 'new' });
  assert.equal(f.calls.filter((c) => c.method === 'POST' && c.path === '/messages').length, 1);
});

for (const by of ['tool', 'filters file'] as const) test(`after a mute and an unmute by the ${by}, a plain answer goes to its topic again`, async (t) => {
  const f = await scoped(t);
  f.message(rawMessage(78));
  await f.flush();
  const mute = async (on: boolean) => {
    if (by === 'tool') assert.equal((await call(f, on ? 'mute_channel' : 'unmute_channel', { channel: 'general' })).refused, false);
    else f.filters.update((v) => ({ ...v, mutedStreams: on ? ['general'] : [] }));
    await f.flush();
  };
  await mute(true);
  await assert.rejects(publish(f), POLICY);
  await mute(false);
  assert.equal((await publish(f)).delivered, true);
  assert.deepEqual(f.calls.filter((c) => c.method === 'POST' && c.path === '/messages').map((c) => c.params.topic), ['topic']);
});

test('a stream taken away and given back while muted revives neither its routing nor a read from before', async (t) => {
  const f = await scoped(t);
  f.message(rawMessage(78));
  await f.flush();
  const read = f.gate.stampOf([12]);
  const release = await f.hold(12);
  f.filters.update((v) => ({ ...v, mutedStreams: ['general'] }));
  assert.equal(f.gate.survives(12, read[0][1]), true);
  f.unsubscribe(12);
  f.subscribe(12);
  f.filters.update((v) => ({ ...v, mutedStreams: [] }));
  assert.ok(f.server.channelManager.hintsOf(GENERAL), 'the cleaning still waits');
  await assert.rejects(publish(f), POLICY);
  assert.equal(f.gate.holds(read), false);
  release();
  await f.flush();
  assert.equal(f.server.channelManager.hintsOf(GENERAL), undefined);
  assert.equal(f.calls.filter((c) => c.method === 'POST' && c.path === '/messages').length, 0);
});

test('a read from before a mute stays refused after the unmute', async (t) => {
  const f = await scoped(t);
  const read = f.gate.stampOf([12]);
  f.filters.update((v) => ({ ...v, mutedStreams: ['general'] }));
  f.filters.update((v) => ({ ...v, mutedStreams: [] }));
  assert.deepEqual([f.gate.holds(read), f.gate.allowed(12)], [false, true]);
});

for (const name of ['listen', 'unlisten'] as const) test(`${name} succeeds when the subscriptions cannot be read again, and nothing is read until they are`, async (t) => {
  t.mock.method(console, 'error', () => {});
  let list: unknown = { result: 'error', msg: 'no' };
  const f = await scoped(t, { routes: {
    'GET /users/me/subscriptions': () => list,
    'DELETE /users/me/subscriptions': { result: 'success', removed: ['other'], not_removed: [] },
  } });
  f.setHistory([rawMessage(78)]);
  (f.gate.subscriptions as any).whenKnown = async () => {};
  const { refused, text } = await call(f, name, { channels: ['other'] });
  assert.equal(refused, false, text);
  assert.equal(JSON.parse(text).result, 'success');
  assert.match(JSON.parse(text).note, /could not be read again/);
  assert.deepEqual([f.gate.known, f.loop.membershipInDoubt], [false, true]);
  for (const channel of ['general', 'other']) assert.match((await call(f, 'fetch_history', { channel })).text, POLICY);
  list = { result: 'success', subscriptions: STREAMS };
  await call(f, name, { channels: ['other'] });
  assert.equal(f.gate.known, false, 'only the event loop ends the doubt');
  await f.loop.readMembership(undefined);
  assert.equal((await call(f, 'fetch_history', { channel: 'general' })).refused, false);
  const again = await call(f, name, { channels: ['other'] });
  assert.equal('note' in JSON.parse(again.text), false);
});

test('while subscriptions are in doubt only messages are held; a vote, a reaction and an edit are dropped', async (t) => {
  const f = await scoped(t);
  f.filters.update((v) => ({ ...v, reactionChannels: ['zulip:general'] }));
  f.message(rawMessage(78));
  await f.flush();
  f.incoming.length = 0;
  f.loop.options.membership.lost();
  f.message(rawMessage(80));
  f.vote();
  f.hooks[3]({ op: 'add', message_id: 78, emoji_name: 'thumbs_up', emoji_code: '1f44d', reaction_type: 'unicode_emoji', user_id: 9 });
  f.hooks[4](edited(78, { content: 'changed', origContent: 'hello' }));
  await f.flush();
  f.setHistory([rawMessage(80)]);
  await f.loop.options.membership.registered(STREAMS);
  for (let i = 0; i < 10; i++) await f.flush();
  assert.match(JSON.stringify(f.incoming), /alpha:80/);
  assert.doesNotMatch(JSON.stringify([f.incoming, f.pushed]), /poll|thumbs_up|changed/);
});

test('an attachment needs a readable message that carries it', async (t) => {
  const f = await scoped(t);
  const path = '/user_uploads/1/ab/test.txt';
  assert.match((await call(f, 'fetch_attachment', { path })).text, /message_id/);
  f.setCurrent(rawMessage(78, 12, { content: 'nothing attached' }));
  assert.match((await call(f, 'fetch_attachment', { path, message_id: 'alpha:78' })).text, POLICY);
  f.unsubscribe(13);
  f.setCurrent(rawMessage(79, 13, { content: `[test.txt](${path})` }));
  assert.match((await call(f, 'fetch_attachment', { path, message_id: 'alpha:79' })).text, POLICY);
});

test('monitoring forgets a stream that was taken away, in every view and after it is given back', async (t) => {
  const f = await scoped(t);
  f.setHistory([rawMessage(78)]);
  await f.tools.handleToolCall('start_monitoring', { channels: ['general'] });
  assert.match(JSON.stringify(f.tools.listResources()), /general/);
  f.unsubscribe(12);
  for (const view of [
    f.tools.listResources(), await f.tools.readResource('zulip://monitoring/status'), await f.tools.readResource('zulip://unread/summary'),
    await f.tools.handleToolCall('get_monitored_channels', {}), await f.tools.handleToolCall('stop_monitoring', {}),
  ]) assert.doesNotMatch(JSON.stringify(view), /general/);
  f.subscribe(12);
  assert.doesNotMatch(JSON.stringify(await f.tools.handleToolCall('get_monitored_channels', {})), /general/);
});

test('monitoring saved by an earlier run is shown only for streams the agent has', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'monitored-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'test.json'), JSON.stringify({ sessionId: 'test', monitoredChannels: {
    general: { channelName: 'general', lastReadMessageId: 70, subscribed: true, streamId: 12 },
    other: { channelName: 'other', lastReadMessageId: 71, subscribed: true },
    gone: { channelName: 'gone', lastReadMessageId: 72, subscribed: true },
  } }));
  const f = await scoped(t, { stateDir: dir });
  f.unsubscribe(13);
  const shown = JSON.stringify(await f.tools.handleToolCall('get_monitored_channels', {}));
  assert.match(shown, /general/);
  assert.doesNotMatch(shown, /other|gone/);
});

test('channel_missed waits for the channel\'s turn, so it never answers from state about to be purged', async (t) => {
  const f = await scoped(t);
  f.message(rawMessage(76));
  await f.flush();
  (f.server.delivery as any).markOpen(GENERAL);
  await request(f, 'channels/close', { channelId: 'zulip:general' });
  await f.flush();
  f.message(rawMessage(78));
  await f.flush();
  assert.equal(f.server.delivery.tally(GENERAL)?.messages, 1);
  const release = await f.hold(12);
  f.unsubscribe(12);
  f.subscribe(12);
  let answered = false;
  const asked = call(f, 'channel_missed', { channel: 'general' }).then((r) => { answered = true; return r; });
  await turn();
  assert.equal(answered, false);
  release();
  assert.equal(JSON.parse((await asked).text).tracked, false);
});

test('what the agent is told about a gap in subscribed mode names no message or stream', async (t) => {
  const f = await scoped(t);
  f.hooks[2]({ kind: 'degraded', text: 'stream #other message 4711', metadata: { platform: 'zulip', lastMessageId: 4711 } });
  await f.flush();
  const told = f.incoming.filter((m) => m.metadata.system);
  assert.ok(told.length > 0);
  assert.doesNotMatch(JSON.stringify(told), /4711|#other/);
});

test('context before inference leaves out a stream taken away while it was read', async (t) => {
  const first = deferred<unknown>();
  let slow = false;
  const f = await scoped(t, { routes: { 'GET /messages': () => (slow ? first.promise : { result: 'success', messages: [], found_newest: true, found_oldest: true }) } });
  slow = true;
  const context = f.server.contextProvider.handleBeforeInference({} as any);
  await turn();
  f.unsubscribe(12);
  f.subscribe(12);
  first.resolve({ result: 'success', messages: [rawMessage(78)], found_newest: true, found_oldest: true });
  assert.doesNotMatch(JSON.stringify(await context), /zulip:general/);
});

test('context already read is left out when its stream is taken away before the answer', async (t) => {
  const second = deferred<unknown>();
  let slow = false;
  const page = (messages: unknown[]) => ({ result: 'success', messages, found_newest: true, found_oldest: true });
  const f = await scoped(t, { routes: { 'GET /messages': (p: any) => (slow && JSON.stringify(p.narrow).includes('13') ? second.promise : page([rawMessage(78)])) } });
  slow = true;
  const reading = f.server.contextProvider.handleBeforeInference({} as any);
  for (let i = 0; i < 5; i++) await turn();
  f.unsubscribe(12);
  f.subscribe(12);
  second.resolve(page([rawMessage(79, 13)]));
  assert.deepEqual((await reading).contextInjections!.map((c) => c.namespace), ['zulip:other']);
});

test('a plain MCP client\'s call reads the subscriptions first and is refused when they cannot be read', async (t) => {
  t.mock.method(console, 'error', () => {});
  let list: unknown = { result: 'success', subscriptions: [STREAMS[0]] };
  const f = await scoped(t, { routes: { 'GET /users/me/subscriptions': () => list } });
  (f.server as any).mcplActive = false;
  f.setHistory([rawMessage(78)]);
  const history = (channel: string) => request(f, 'tools/call', { name: 'fetch_history', arguments: { channel } });
  assert.notEqual((await history('general')).isError, true);
  assert.equal((await history('other')).isError, true);
  list = { result: 'error', msg: 'no' };
  assert.equal((await history('general')).isError, true);
});

test('no tool, resource or channel request shows anything of a stream the agent was not given', async (t) => {
  const SECRET = /other|secret|4711/i;
  const hidden = (id = 4711) => rawMessage(id, 13, { subject: 'secret topic', content: 'secret text', sender_full_name: 'Secret Author', submessages: rawPoll().submessages });
  const f = await scoped(t, { routes: {
    'GET /streams': { result: 'success', streams: STREAMS },
    'GET /messages': () => ({ result: 'success', messages: [hidden(), rawMessage(78)], found_newest: true, found_oldest: true, anchor: 78 }),
    'GET /messages/:id': (_p: unknown, c: any) => ({ result: 'success', message: hidden(c.id) }),
    'GET /users/me/:id/topics': (_p: unknown, c: any) => ({ result: 'success', topics: [c.id === 13 ? { name: 'secret topic', max_id: 4711 } : { name: 'topic', max_id: 78 }] }),
    'GET /realm/emoji': { result: 'success', emoji: {} },
    'GET /users/me': { result: 'success', user_id: 1 },
    'POST /submessage': { result: 'error', msg: 'secret refusal' },
    'POST /messages': { result: 'error', msg: 'secret refusal' },
    'PATCH /messages/:id': { result: 'error', msg: 'secret refusal' },
    'DELETE /messages/:id': { result: 'error', msg: 'secret refusal' },
    'POST /messages/:id/reactions': { result: 'error', msg: 'secret refusal' },
    'DELETE /messages/:id/reactions': { result: 'error', msg: 'secret refusal' },
    'DELETE /users/me/subscriptions': { result: 'error', msg: 'secret refusal' },
    'POST /users/me/subscriptions': { result: 'error', msg: 'secret refusal' },
  } });
  await f.tools.handleToolCall('start_monitoring', { channels: ['general', 'other'] });
  f.unsubscribe(13);
  await f.flush();
  const id = 'alpha:5000';
  const { tools } = await request(f, 'tools/list');
  const args: Record<string, unknown> = {
    channel: 'other', channels: ['other'], stream: 'other', message_id: id, reply_to: undefined, type: 'stream', to: 'other', topic: 'x', content: `[[msg:${id}]]`,
    path: '/user_uploads/1/a.txt', url: '/user_uploads/1/a.txt', query: 'x', emoji: 'eyes', emoji_name: 'eyes', question: 'x?', options: ['a', 'b'], option: 'Yes', scope: 'all', visible: true, name: 'x',
  };
  const answers: [string, unknown][] = [];
  for (const { name, inputSchema } of tools) {
    const known = Object.fromEntries(Object.keys(inputSchema.properties ?? {}).filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));
    const wide = Object.fromEntries(Object.entries(known).filter(([k]) => !['channel', 'channels', 'stream', 'to'].includes(k)));
    const near = { ...known, ...('channel' in known ? { channel: 'general' } : {}), ...('channels' in known ? { channels: ['general'] } : {}), ...('stream' in known ? { stream: 'general' } : {}), ...('to' in known ? { to: 'general' } : {}) };
    for (const given of [known, wide, near, { reply_to: id, message_id: id, content: 'x', question: 'x?', options: ['a', 'b'] }]) answers.push([`${name} ${JSON.stringify(given)}`, await call(f, name, given as Record<string, unknown>)]);
  }
  const listed = await request(f, 'resources/list');
  answers.push(['resources/list', listed]);
  for (const { uri } of [...listed.resources, { uri: 'zulip://channel/other/unread' }, { uri: 'zulip://channel/general/unread' }]) answers.push([uri, await request(f, 'resources/read', { uri })]);
  answers.push(['channels/list', await request(f, 'channels/list')], ['context', await f.server.contextProvider.handleBeforeInference({} as any)]);
  const leaks = answers.filter(([what, answer]) => SECRET.test((what.includes('other') ? JSON.stringify(answer).replace(/other/g, '') : JSON.stringify(answer)).replace(/another|otherwise/gi, '')));
  assert.deepEqual(leaks, []);
  assert.ok(answers.length > 100);
});

const edited = (id: number, extra: Record<string, unknown>) => ({
  kind: 'edit', messageId: id, messageIds: [id], actorId: 9, content: null, origContent: null, origTopic: null, flags: [], topic: null, newStreamId: null, streamId: 12, editedAt: 1700000001, ...extra,
});
const quoting = (id: number, target: number) => rawMessage(id, 12, { content: `@_**Bot|1** [said](https://alpha.example.invalid/#narrow/channel/13-other/topic/t/near/${target}):\n\`\`\`quote\nx\n\`\`\`\nyes` });
const publish = (f: Awaited<ReturnType<typeof liveServer>>) => f.server.channelManager.publish({ conversationId: 'test', channelId: 'zulip:general', content: [{ type: 'text', text: 'my answer' }] } as any);

test('while polls fail no stream is readable, and the agent is told to try again', async (t) => {
  const f = await scoped(t);
  f.setHistory([rawMessage(78)]);
  f.loop.options.membership.lost();
  (f.gate.subscriptions as any).whenKnown = async () => {};
  const { refused, text } = await call(f, 'fetch_history', { channel: 'general' });
  assert.ok(refused);
  assert.match(text, /subscribed-stream policy: .*try again/);
  await f.loop.options.membership.registered(undefined);
  assert.equal((await call(f, 'fetch_history', { channel: 'general' })).refused, false);
});

test('raw messages leave out an edit history that names a stream the agent cannot read', async (t) => {
  const f = await scoped(t);
  f.unsubscribe(13);
  const inside = [{ user_id: 9, timestamp: 1700000001, prev_topic: 'before', topic: 'topic' }];
  f.setHistory([
    rawMessage(78, 12, { edit_history: [{ user_id: 9, timestamp: 1700000002, prev_stream: 13, stream: 12, prev_topic: 'secret plans' }, { user_id: 9, timestamp: 1700000001, prev_content: 'secret text' }] }),
    rawMessage(79, 12, { edit_history: inside }),
  ]);
  const { text } = await call(f, 'get_channel_history', { channel: 'general', format: 'raw', start_date: '2020-01-01' });
  assert.doesNotMatch(text, /secret/);
  const shown = JSON.parse(JSON.parse(text).formatted_history);
  assert.deepEqual(shown.map((m: any) => m.edit_history), [undefined, inside]);
});

test('what happens to a message while it is in a stream the agent cannot read stays there', async (t) => {
  const f = await scoped(t);
  f.filters.update((v) => ({ ...v, reactionChannels: ['zulip:general'] }));
  f.message(rawMessage(78), ['mentioned']);
  f.message(rawMessage(79), ['mentioned']);
  await f.flush();
  f.unsubscribe(13);
  await f.flush();
  const from = f.incoming.length;
  f.setCurrent(rawMessage(78, 13, { subject: 'secret plans' }));
  f.hooks[4](edited(78, { origTopic: 'topic', newStreamId: 13 }));
  f.hooks[3]({ op: 'add', message_id: 78, emoji_name: 'secret_emoji', emoji_code: '1f44d', reaction_type: 'unicode_emoji', user_id: 55, user: { full_name: 'Secret Reactor' } });
  for (let i = 0; i < 5; i++) await turn();
  f.setCurrent(rawMessage(79));
  f.hooks[4](edited(79, { origTopic: 'topic', newStreamId: 13 }));
  f.hooks[4](edited(79, { origTopic: 'topic', topic: 'secret plans', streamId: 13 }));
  f.hooks[4](edited(79, { content: 'secret text', origContent: 'hello', streamId: 13 }));
  f.hooks[4](edited(79, { origTopic: 'secret plans', topic: 'topic', newStreamId: 12, streamId: 13 }));
  await f.flush();
  const told = f.incoming.slice(from);
  assert.doesNotMatch(JSON.stringify([told, f.pushed]), /secret/i);
  assert.deepEqual(told.map((m) => /no longer visible/.test(m.content[0].text)), [true, true]);
});

test('renaming a muted stream keeps it muted for a plain MCP client', async (t) => {
  let subscriptions: unknown = STREAMS;
  const f = await scoped(t, { env: { ZULIP_MUTED_STREAMS: 'other' }, routes: { 'GET /users/me/subscriptions': () => ({ result: 'success', subscriptions }) } });
  (f.server as any).mcplActive = false;
  f.setHistory([rawMessage(79, 13)]);
  const history = (channel: string) => request(f, 'tools/call', { name: 'fetch_history', arguments: { channel } });
  assert.equal((await history('other')).isError, true);
  subscriptions = [STREAMS[0], { stream_id: 13, name: 'renamed' }];
  assert.equal((await history('renamed')).isError, true);
  assert.deepEqual(f.filters.current().mutedStreams, ['renamed']);
});

test('publishing works on after the queue is registered again, and does not depend on a stream that was only quoted', async (t) => {
  const f = await scoped(t);
  f.setCurrent(rawMessage(60, 13, { sender_id: 1 }));
  f.message(quoting(78, 60));
  await f.flush();
  assert.equal(f.incoming[0].metadata.replyToSelf, true);
  const { beforeRegister, registered } = f.loop.options.membership;
  beforeRegister();
  await registered(STREAMS);
  assert.equal((await publish(f)).delivered, true);
  f.unsubscribe(13);
  assert.equal((await publish(f)).delivered, true);
  assert.equal(f.calls.filter((c) => c.method === 'POST' && c.path === '/messages').at(-1)!.params.topic, 'topic');
});

test('a message carries the stamp of its own stream only, not of one it quotes', async (t) => {
  const f = await scoped(t);
  f.setCurrent(rawMessage(60, 13, { sender_id: 1 }));
  f.message(quoting(78, 60));
  for (let i = 0; i < 5; i++) await turn();
  f.unsubscribe(13);
  await f.flush();
  assert.deepEqual(f.incoming.map((m) => m.messageId), ['alpha:78']);
  assert.equal(f.reads('/messages/78'), 0);
});

test('routing hints keep the stamp of their own channel only', async (t) => {
  const f = await scoped(t);
  const channels = (f.server as any).channelManager;
  channels.noteConversation(GENERAL, { messageId: '78', threadId: 'topic', metadata: {}, read: [[12, 1], [13, 1]] });
  assert.deepEqual(channels.lastIncoming.get(GENERAL).hints.read, [[12, 1]]);
});

test('an event of a stream the agent cannot read is ignored and its message forgotten', async (t) => {
  const f = await scoped(t);
  f.message(rawMessage(78));
  await f.flush();
  const { adapter } = f.server as any;
  assert.ok(adapter.seen.has(78));
  f.unsubscribe(13);
  await f.flush();
  assert.equal(adapter.asSeenFromHere(edited(78, { content: 'secret', streamId: 13 })), null);
  assert.equal(adapter.seen.has(78), false);
});

for (const busy of [false, true]) test(`a stream given back before its channel was taken from the host is announced again, channel busy=${busy}`, async (t) => {
  const f = await scoped(t);
  f.message(rawMessage(78));
  await f.flush();
  const release = busy ? await f.hold(12) : () => {};
  f.unsubscribe(12);
  f.subscribe(12);
  await turn();
  release();
  for (let i = 0; i < 5; i++) await f.flush();
  assert.deepEqual(f.changed.at(-1).added.map((c: any) => c.id), ['zulip:general']);
  assert.deepEqual((await request(f, 'channels/list')).channels.map((c: any) => c.id).sort(), ['zulip:general', 'zulip:other']);
});

for (const lost of ['a quoted stream', 'the subscriptions'] as const) test(`a gap is still read when ${lost} went while its history was coming`, async (t) => {
  let slow: ReturnType<typeof deferred<unknown>> | null = null;
  const f = await scoped(t, { routes: { 'GET /messages/:id': (_p: unknown, c: any) => (c.id === 61 && slow ? slow.promise : { result: 'success', message: rawMessage(c.id, 13) }) } });
  f.message(rawMessage(78));
  await f.flush();
  slow = deferred<unknown>();
  f.setHistory([rawMessage(80), quoting(81, 60), quoting(82, 61)]);
  f.hooks[2]({ kind: 'gap', text: 'gap', metadata: {} });
  for (let i = 0; i < 20; i++) await turn();
  assert.equal(f.reads('/messages/61'), 1);
  if (lost === 'a quoted stream') f.unsubscribe(13);
  else f.loop.options.membership.lost();
  slow.resolve({ result: 'success', message: rawMessage(61, 13) });
  for (let i = 0; i < 5; i++) await turn();
  if (lost === 'the subscriptions') await f.loop.options.membership.registered(undefined);
  for (let i = 0; i < 10; i++) await f.flush();
  f.message(rawMessage(90));
  await f.flush();
  assert.deepEqual(f.incoming.filter((m) => !m.metadata.system).map((m) => m.messageId), ['alpha:78', 'alpha:80', 'alpha:81', 'alpha:82', 'alpha:90']);
});
