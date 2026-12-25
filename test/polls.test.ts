import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { streamKey } from '../src/channel-key.ts';
import { buildServerCapabilities, featureSetForTool } from '../src/feature-sets.ts';
import { idToolDefinitions, MessageIds } from '../src/message-ids.ts';
import { ZulipEventLoop } from '../src/platforms/zulip-events.ts';
import { POLL_LIMITS, POLL_READ_TIMEOUT_MS, PollLookups, pollsEnabled, PollUsers, reconstructPoll, resolvePollOption } from '../src/polls.ts';
import { withToolClasses } from '../src/tool-classes.ts';
import { ZulipToolRuntime } from '../src/tool-runtime.ts';
import { pollToolDefinitions, toolDefinitions, toolDefinitionsFor } from '../src/tools.ts';
import { deferred, liveServer, rawMessage, rawPoll, turn } from './live-server.ts';
import { standInApi } from './zulip-stand-in.ts';

const sub = (id: number, value: unknown, sender_id = 7) => ({ id, message_id: 77, sender_id, msg_type: 'widget', content: JSON.stringify(value) });
const init = sub(1, { widget_type: 'poll', extra_data: { question: 'Ready?', options: ['Yes', 'Wait'] } });
const vote = (id: number, yes = true, sender = 7) => sub(id, { type: 'vote', key: 'canned,0', vote: yes ? 1 : -1 }, sender);
const raw = (extra = {}) => ({
  id: 77, sender_id: 1, sender_full_name: 'Test Bot', sender_email: 'bot@example.invalid', type: 'stream', display_recipient: 'general',
  stream_id: 12, subject: 'topic', content: '/poll Ready?\nYes\nWait', timestamp: 1700000000, submessages: [init] as unknown[], ...extra,
});
const POLL_TOOLS = ['send_poll', 'get_poll_results', 'vote_poll'];

function runtime(t: any, { polls = true, message = raw() } = {}) {
  let current: any = message;
  const { api, calls } = standInApi({
    'GET /messages/:id': () => ({ result: 'success', message: current }),
    'GET /users': { result: 'success', members: [{ user_id: 7, full_name: 'Voter', email: 'voter@example.invalid' }] },
    'POST /messages': { result: 'success', id: 78 },
    'POST /submessage': (p: any) => {
      current.submessages.push(sub(current.submessages.length + 1, JSON.parse(p.content), 1));
      return { result: 'success' };
    },
  });
  const dir = mkdtempSync(join(tmpdir(), 'poll-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const session = { api, selfUserId: 1, realm: 'https://alpha.example.invalid', authHeader: '', sessionId: 'test' };
  const tools = new ZulipToolRuntime(session as any, dir, { messageIds: new MessageIds('alpha', 'strict'), polls });
  return { api, tools, calls, set: (m: any) => { current = m; }, writes: () => calls.filter((c) => c.method === 'POST') };
}

test('the poll state orders submessages, takes added options and refuses an ambiguous option', () => {
  const added = sub(3, { type: 'new_option', idx: 0, option: 'Review' }, 8);
  const state = reconstructPoll([vote(4), added, init, vote(2), vote(5, false)])!;
  assert.equal(state.options.get('canned,0')!.voters.size, 0);
  assert.equal(resolvePollOption(state, 'Review').key, '8,0');
  assert.throws(() => resolvePollOption(state, 'missing'), /unknown/);
  assert.equal(reconstructPoll([sub(1, { widget_type: 'other' })]), null);
  assert.equal(reconstructPoll(undefined), null);
  const collision = reconstructPoll([sub(1, { widget_type: 'poll', extra_data: { question: 'Q', options: ['canned,1', 'Yes'] } })])!;
  assert.throws(() => resolvePollOption(collision, 'canned,1'), /ambiguous/);
  const many = Array.from({ length: POLL_LIMITS.voters + 1 }, (_, i) => vote(i + 2, true, i + 1));
  assert.ok(reconstructPoll([init, ...many], POLL_LIMITS.voters + 1)!.options.get('canned,0')!.voters.has(POLL_LIMITS.voters + 1));
});

test('send_poll posts one unsplit poll as written and checks it before any request', async (t) => {
  const f = runtime(t);
  const result = await f.tools.handleToolCall('send_poll', { type: 'stream', to: 'general', topic: 'topic', question: '[[msg:literal]]?', options: ['A | B', 'Wait'] });
  assert.equal(result.id, 'alpha:78');
  assert.deepEqual(f.writes().map((c) => c.params), [{ type: 'stream', to: 'general', topic: 'topic', content: '/poll [[msg:literal]]?\nA | B\nWait' }]);
  f.calls.length = 0;
  for (const options of [[], ['one'], ['one\ntwo', 'three']]) {
    await assert.rejects(f.tools.handleToolCall('send_poll', { type: 'stream', to: 'general', topic: 'topic', question: 'Q', options }), /options must contain/);
  }
  await assert.rejects(f.tools.handleToolCall('send_poll', { question: 'x'.repeat(10001), options: ['A', 'B'] }), /cannot be split/);
  await assert.rejects(f.tools.handleToolCall('send_poll', { question: 'Q', options: ['A', 'B'] }), /type and to are required/);
  await assert.rejects(f.tools.handleToolCall('send_poll', { type: 'stream', to: 'general', question: 'Q', options: ['A', 'B'] }), /topic is required/);
  assert.equal(f.calls.length, 0);
});

test('send_poll answers a message where it is and is part of the rollback record', async (t) => {
  const f = runtime(t);
  const sent: unknown[] = [];
  f.tools.onSent = (s) => { sent.push(s); };
  const result = await f.tools.handleToolCall('send_poll', { reply_to: 'alpha:77', question: 'Q', options: ['A', 'B'] });
  assert.deepEqual(result, { result: 'success', id: 'alpha:78', channelId: 'zulip:general', channel: 'general', topic: 'topic' });
  assert.deepEqual(f.writes()[0].params, { type: 'stream', to: 12, topic: 'topic', content: '/poll Q\nA\nB' });
  assert.deepEqual(sent, [{ messageId: '78', channelId: 'zulip:general', content: '/poll Q\nA\nB' }]);
  await assert.rejects(f.tools.handleToolCall('send_poll', { reply_to: 'beta:77', question: 'Q', options: ['A', 'B'] }), /differs/);
});

test('voting toggles or sets against a fresh read, and results name the voters', async (t) => {
  const f = runtime(t);
  const call = (value?: boolean) => f.tools.handleToolCall('vote_poll', { message_id: 'alpha:77', option: 'Yes', ...(value === undefined ? {} : { vote: value }) });
  assert.deepEqual(await call(true), { message_id: 'alpha:77', key: 'canned,0', text: 'Yes', vote: true });
  assert.equal((await call(true)).vote, true);
  assert.equal((await call()).vote, false);
  assert.equal(f.calls.filter((c) => c.path === '/messages/77').length, 3);
  assert.deepEqual(f.writes().map((c) => [c.params.message_id, JSON.parse(c.params.content as string).vote]), [[77, 1], [77, -1]]);
  f.set(raw({ submessages: [init, vote(2), vote(3, true, 8)] }));
  const result = await f.tools.handleToolCall('get_poll_results', { message_id: 'alpha:77' });
  assert.equal(result.message_id, 'alpha:77');
  assert.deepEqual(result.options[0], { key: 'canned,0', text: 'Yes', count: 2, voters: [{ id: 7, name: 'Voter' }, { id: 8, name: 'user 8' }] });
  const before = f.writes().length;
  await assert.rejects(f.tools.handleToolCall('vote_poll', { message_id: 'alpha:77', option: 'missing' }), /unknown/);
  await assert.rejects(f.tools.handleToolCall('vote_poll', { message_id: 'beta:77', option: 'Yes' }), /differs/);
  await assert.rejects(f.tools.handleToolCall('get_poll_results', { message_id: 77 }), /bare ID is refused/);
  assert.equal(f.writes().length, before);
});

test('voting keeps to the stream and direct-message filters', async (t) => {
  const f = runtime(t);
  f.tools.setPollFilters({ streamAllowed: () => true, streamMuted: () => true, dmAllowed: () => false });
  await assert.rejects(f.tools.handleToolCall('vote_poll', { message_id: 'alpha:77', option: 'Yes' }), /stream read policy/);
  f.set(raw({ type: 'private', display_recipient: [{ id: 1 }, { id: 7 }] }));
  await assert.rejects(f.tools.handleToolCall('vote_poll', { message_id: 'alpha:77', option: 'Yes' }), /DM read policy/);
  assert.equal(f.writes().length, 0);
});

test('without the flag nothing about polls is listed, declared, registered or callable', async (t) => {
  assert.deepEqual([undefined, '', '0', 'true', '1'].map((v) => pollsEnabled({ ZULIP_POLLS: v })), [false, false, false, false, true]);
  assert.equal(toolDefinitionsFor(), toolDefinitions);
  const off = runtime(t, { polls: false });
  for (const name of POLL_TOOLS) await assert.rejects(off.tools.handleToolCall(name, {}), { message: `Unknown tool: ${name}` });
  assert.equal(off.calls.length, 0);
  assert.doesNotMatch(JSON.stringify(buildServerCapabilities({ typing: true })), /poll/);
  const live = await liveServer(t, { polls: false });
  assert.equal(live.hooks[5], undefined);
});

test('the queue asks for submessages only when something takes them', async () => {
  for (const wanted of [false, true]) {
    const loop = new ZulipEventLoop();
    const got: unknown[] = [];
    let polled = false;
    const { api, calls } = standInApi({
      'POST /register': { result: 'success', queue_id: 'q', last_event_id: -1 },
      'GET /events': () => {
        if (polled) loop.stop();
        polled = true;
        return { result: 'success', events: [{ id: 1, type: 'submessage', msg_type: 'widget', content: '{}', message_id: 7, submessage_id: 2, sender_id: 9 }] };
      },
    });
    await loop.start(api, () => {}, undefined, undefined, undefined, wanted ? (s) => { got.push(s); } : undefined);
    assert.deepEqual(calls[0].params.event_types, ['message', 'reaction', 'update_message', 'delete_message', 'stream', ...(wanted ? ['submessage'] : [])]);
    assert.deepEqual(got, wanted ? [{ id: 2, message_id: 7, sender_id: 9, msg_type: 'widget', content: '{}' }] : []);
  }
});

test('with the flag the poll tools follow the others, classed, scoped to a feature set and tagged once', () => {
  const all = toolDefinitionsFor({ polls: true });
  assert.deepEqual(all.slice(0, toolDefinitions.length), toolDefinitions);
  assert.deepEqual(all.slice(toolDefinitions.length).map((t) => t.name), POLL_TOOLS);
  for (const tool of withToolClasses(pollToolDefinitions)) assert.deepEqual(tool._meta?.['mcpl/class'], ['comms']);
  assert.deepEqual(POLL_TOOLS.map(featureSetForTool), ['zulip.messaging', 'zulip.history', 'zulip.messaging']);
  const tagged = idToolDefinitions(all, new MessageIds('alpha', 'strict'));
  for (const name of ['send_message', 'send_poll']) {
    const field = (tagged.find((t) => t.name === name)!.inputSchema.properties as any).reply_to;
    assert.equal(field.description.match(/Use alpha:<n>/g).length, 1, name);
  }
  const manifest = buildServerCapabilities({ typing: true, polls: true }) as any;
  assert.ok(manifest.featureSets['zulip.messaging'].tagOntology.tags['zulip:poll-vote']);
});

test('a vote on an open channel carries the poll, the option and the voter as data', async (t) => {
  const f = await liveServer(t);
  f.vote();
  await f.flush();
  assert.equal(f.incoming.length, 1);
  const { timestamp: _at, ...message } = f.incoming[0];
  assert.deepEqual(message, {
    channelId: 'zulip:general',
    messageId: 'poll:77:2',
    threadId: 'topic',
    author: { id: '9', name: 'Human' },
    content: [{ type: 'text', text: "[poll vote] Human voted 'Yes' on poll alpha:77 'Ready?'" }],
    tags: ['zulip:poll-vote', 'chat:addressed'],
    metadata: {
      pollVote: true, pollMessageId: 'alpha:77', optionKey: 'canned,0', optionText: 'Yes', voterId: 9, action: 'vote', question: 'Ready?',
      onOwnMessage: true, topic: 'topic', isDM: false, senderEmail: 'human@example.invalid', attributed: true,
    },
  });
  assert.equal(f.server.delivery.watermark(streamKey(12)), undefined);
  assert.equal(f.server.channelManager.hintsOf(streamKey(12)), undefined);
  const plain = await liveServer(t, { mode: 'legacy' });
  plain.vote();
  await plain.flush();
  assert.equal(plain.incoming[0].metadata.pollMessageId, 77);
});

for (const open of [true, false]) test(`the bot's own vote tells it nothing, channel open=${open}`, async (t) => {
  const f = await liveServer(t, { open });
  const read = f.reads('/messages/77');
  f.vote(2, 1, 1);
  await f.flush();
  assert.deepEqual([f.incoming, f.pushed, f.reads('/messages/77')], [[], [], read]);
  f.vote(3);
  await f.flush();
  assert.equal(f.incoming.length + f.pushed.length, 1);
});

test('a vote waits its channel\'s turn, not another\'s, and reads the poll only then', async (t) => {
  const f = await liveServer(t);
  const release = await f.hold(12);
  f.vote();
  f.message(rawMessage(80, 13));
  await turn();
  assert.equal(f.reads('/messages/77'), 0);
  await f.server.channelManager.flush();
  assert.deepEqual(f.incoming.map((m) => m.messageId), ['alpha:80']);
  release();
  await f.flush();
  assert.deepEqual(f.incoming.map((m) => m.messageId), ['alpha:80', 'poll:77:2']);
});

test('votes, messages, reactions and edits keep their order on one channel', async (t) => {
  const f = await liveServer(t);
  f.filters.update((v) => ({ ...v, reactionChannels: ['zulip:general'] }));
  f.vote();
  f.message(rawMessage(78));
  f.hooks[3]({ op: 'add', message_id: 77, emoji_name: 'thumbs_up', emoji_code: '1f44d', reaction_type: 'unicode_emoji', user_id: 9 });
  f.hooks[4]({ kind: 'edit', messageId: 77, messageIds: [77], actorId: 9, content: 'changed', origContent: 'was', origTopic: null, flags: [], topic: null, newStreamId: null, streamId: 12, editedAt: 1700000001 });
  f.vote(3, -1);
  await f.flush();
  assert.deepEqual(f.incoming.map((m) => (m.metadata.pollVote ? m.metadata.action : m.metadata.reaction ? 'reaction' : m.metadata.change ?? 'message')),
    ['vote', 'message', 'reaction', 'edit', 'unvote']);
  assert.equal(f.reads('/messages/77'), 2);
  assert.equal(f.server.delivery.watermark(streamKey(12)), 78);
});

test('a vote on a poll that moved goes to the channel it is in now, behind what that channel holds', async (t) => {
  const f = await liveServer(t);
  const release = await f.hold(13);
  f.setCurrent(rawPoll(13, { subject: 'moved' }));
  f.vote();
  for (let i = 0; i < 5; i++) await turn();
  await f.server.channelManager.flush();
  assert.equal(f.incoming.length, 0);
  release();
  await f.flush();
  assert.deepEqual(f.incoming.map((m) => [m.channelId, m.threadId]), [['zulip:other', 'moved']]);
});

test('a vote on a poll the adapter has not seen is placed without waiting for any channel', async (t) => {
  const f = await liveServer(t);
  (f.adapter as any).seen.clear();
  await f.hold(12);
  f.setCurrent(rawPoll(13));
  f.vote();
  while (f.incoming.length === 0) {
    await turn();
    await f.server.channelManager.flush();
  }
  assert.equal(f.incoming[0].channelId, 'zulip:other');
});

test('a lookup without an answer delays no message, and its vote is dropped at the bound', async (t) => {
  const answer = deferred<any>();
  const f = await liveServer(t, { routes: { 'GET /messages/:id': () => answer.promise } });
  (f.adapter as any).seen.clear();
  t.mock.method(console, 'error', () => {});
  const timers = t.mock.timers as unknown as { enable(apis: unknown): void };
  try { timers.enable({ apis: ['setTimeout'] }); } catch { timers.enable(['setTimeout']); }
  f.vote();
  f.message(rawMessage(98, 12));
  f.message(rawMessage(99, 13));
  await f.flush();
  assert.deepEqual(f.incoming.map((m) => m.messageId), ['alpha:98', 'alpha:99']);
  t.mock.timers.tick(POLL_READ_TIMEOUT_MS);
  await turn();
  answer.resolve({ result: 'success', message: rawPoll(13) });
  await turn();
  await f.flush();
  assert.equal(f.incoming.length, 2);
  t.mock.timers.reset();
});

test('on a closed channel only votes on the bot\'s own poll are pushed, and nothing is tallied', async (t) => {
  const f = await liveServer(t, { open: false });
  f.vote();
  await f.flush();
  assert.equal(f.incoming.length, 0);
  assert.equal(f.pushed.length, 1);
  assert.equal(f.pushed[0].eventId, 'zulip_poll:77:2');
  assert.equal(f.pushed[0].origin.pollMessageId, 'alpha:77');
  assert.equal(f.pushed[0].origin.optionText, 'Yes');
  f.setCurrent(rawPoll(12, { sender_id: 9 }));
  f.vote(3);
  await f.flush();
  assert.equal(f.pushed.length, 1);
  assert.equal(f.server.delivery.tally(streamKey(12)), undefined);
});

test('votes keep to mutes, the stream allowlist, the DM allowlist and the messaging feature set', async (t) => {
  const f = await liveServer(t);
  f.filters.update((v) => ({ ...v, mutedStreams: ['general'] }));
  f.vote();
  await f.flush();
  f.filters.update((v) => ({ ...v, mutedStreams: [], streams: ['other'] }));
  f.vote(3);
  await f.flush();
  f.filters.update((v) => ({ ...v, streams: ['general', 'other'], dmUsers: ['8'] }));
  const party = (id: number, name: string) => ({ id, full_name: name, email: `${name}@example.invalid` });
  f.setCurrent(rawPoll(12, { type: 'private', stream_id: undefined, subject: '', display_recipient: [party(1, 'bot'), party(9, 'human')] }));
  f.vote(4);
  await f.flush();
  f.setCurrent(rawPoll());
  f.server.grant.apply({ disabled: ['zulip.messaging'] } as any, 'notification');
  f.vote(5);
  await f.flush();
  assert.deepEqual([f.incoming, f.pushed], [[], []]);
});

test('a direct-message poll the host has no channel for is registered before its vote is pushed', async (t) => {
  const f = await liveServer(t);
  const party = (id: number, name: string) => ({ id, full_name: name, email: `${name}@example.invalid` });
  f.setCurrent(rawPoll(12, { type: 'private', stream_id: undefined, subject: '', display_recipient: [party(1, 'bot'), party(9, 'human')] }));
  f.vote();
  for (let i = 0; i < 5; i++) await turn();
  await f.flush();
  assert.equal(f.changed.at(-1).added[0].id, 'zulip:dm:9');
  assert.equal(f.pushed.length, 1);
  assert.equal(f.pushed[0].origin.mcplChannelId, 'zulip:dm:9');
});

test('lookups have a budget, and user names are read again only for an unknown voter after a while', async () => {
  let now = 0;
  const { api, calls } = standInApi({
    'GET /messages/:id': (_p: unknown, c: any) => ({ result: 'success', message: raw({ id: c.id }) }),
    'GET /users': () => ({ result: 'success', members: calls.filter((c) => c.path === '/users').length > 1 ? [{ user_id: 7, full_name: 'Voter', email: 'v' }] : [] }),
  });
  const lookups = new PollLookups(() => now);
  for (let i = 0; i < POLL_LIMITS.lookups; i++) await lookups.message(api, 77);
  await assert.rejects(lookups.message(api, 77), /too many/);
  now += 3000;
  await lookups.message(api, 77);
  const users = new PollUsers(() => now);
  assert.equal(await users.find(api, 7), undefined);
  assert.equal(await users.find(api, 7), undefined);
  assert.equal(calls.filter((c) => c.path === '/users').length, 1);
  now += 60_000;
  assert.deepEqual(await users.find(api, 7), { name: 'Voter', email: 'v' });
  assert.deepEqual(await users.find(api, 7), { name: 'Voter', email: 'v' });
  assert.equal(calls.filter((c) => c.path === '/users').length, 2);
});
