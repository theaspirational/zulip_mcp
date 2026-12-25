import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  McplConnection,
  method,
  type ChannelDescriptor,
  type ChannelsIncomingParams,
  type ChannelsRegisterParams,
  type IncomingChannelMessage,
  type PushEventParams,
} from '@animalabs/mcpl-core';
import { contractEnv } from './env.ts';
import { apis, newStream, uniqueName, until } from './zulip.ts';

const env = contractEnv();
const { user, bot } = apis(env);
const BIN = join(import.meta.dirname, '../../build/index.js');

const GRANT = [
  'tools',
  'pushEvents',
  'channels.acknowledge',
  'channels.streaming',
  'channels.register',
  'channels.lifecycle',
  'channels.publish',
  'channels.incoming',
  'channels.typing',
  'contextHooks.beforeInference.inject.beforeUser',
];

interface Served {
  host: McplConnection;
  incoming: IncomingChannelMessage[];
  pushed: PushEventParams[];
  stop(): Promise<void>;
}

async function serve(extraEnv: NodeJS.ProcessEnv = {}): Promise<Served> {
  const stateDir = mkdtempSync(join(tmpdir(), 'zulip-contract-e2e-'));
  const child = spawn(process.execPath, [BIN, '--stdio'], {
    env: { ...process.env, ZULIP_STATE_DIR: stateDir, ...extraEnv },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  const host = McplConnection.fromStreams(child.stdout, child.stdin);
  const incoming: IncomingChannelMessage[] = [];
  const pushed: PushEventParams[] = [];
  host.on('request', (req) => {
    if (req.method === method.CHANNELS_REGISTER || req.method === method.CHANNELS_CHANGED) {
      const p = req.params as ChannelsRegisterParams & { added?: ChannelDescriptor[] };
      host.sendResponse(req.id, { results: (p.channels ?? p.added ?? []).map((c) => ({ id: c.id, accepted: true })) });
    } else if (req.method === method.CHANNELS_INCOMING) {
      const p = req.params as ChannelsIncomingParams;
      incoming.push(...p.messages);
      host.sendResponse(req.id, { results: p.messages.map((m) => ({ messageId: m.messageId, accepted: true })) });
    } else if (req.method === method.PUSH_EVENT) {
      pushed.push(req.params as PushEventParams);
      host.sendResponse(req.id, { accepted: true });
    } else {
      host.sendError(req.id, -32601, `unexpected ${req.method}`);
    }
  });
  const stop = async () => {
    child.stdin.end();
    const code = await Promise.race([exited, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 10_000))]);
    if (code === 'timeout') {
      child.kill('SIGKILL');
      await exited;
    }
    host.close();
    rmSync(stateDir, { recursive: true, force: true });
  };
  try {
    await host.sendRequest(method.INITIALIZE, {
      protocolVersion: '2025-03-26',
      capabilities: { experimental: { mcpl: { version: '0.5', channels: true } } },
      clientInfo: { name: 'contract-host', version: '0' },
    });
    host.sendNotification('notifications/initialized');
    await host.sendRequest(method.FEATURE_SETS_UPDATE, { effectiveCapabilities: GRANT });
  } catch (err) {
    await stop();
    throw err;
  }
  return { host, incoming, pushed, stop };
}

async function registered(host: McplConnection, channelId: string): Promise<void> {
  await until(async () => {
    const listed = (await host.sendRequest(method.CHANNELS_LIST)) as { channels: ChannelDescriptor[] };
    return listed.channels.some((c) => c.id === channelId) ? true : undefined;
  }, `${channelId} to be registered`);
}

const NOT_GIVEN = /subscribed-stream policy/;

async function readsHistory(host: McplConnection, stream: string, content: string): Promise<void> {
  const read = await callTool(host, 'fetch_history', { channel: stream });
  assert.equal(read.refused, false, read.text);
  assert.ok(read.text.includes(content), read.text);
}

async function historyRefused(host: McplConnection, stream: string, content: string): Promise<void> {
  const read = await callTool(host, 'fetch_history', { channel: stream });
  assert.equal(read.refused, true, read.text);
  assert.match(read.text, NOT_GIVEN);
  assert.equal(read.text.includes(content), false);
}

async function unregistered(host: McplConnection, channelId: string): Promise<void> {
  await until(async () => {
    const listed = (await host.sendRequest(method.CHANNELS_LIST)) as { channels: ChannelDescriptor[] };
    return listed.channels.some((c) => c.id === channelId) ? undefined : true;
  }, `${channelId} to be gone`);
}

async function callTool(host: McplConnection, name: string, args: Record<string, unknown>): Promise<{ refused: boolean; text: string }> {
  const result = (await host.sendRequest('tools/call', { name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { refused: result.isError === true, text: result.content.map((c) => c.text).join('\n') };
}

test('end to end: a second user\'s message reaches the host, and the host\'s plain answer lands in its topic', async () => {
  const stream = await newStream(env, 'e2e');
  const topic = 'the question';
  const botId = await bot.myId();
  const { host, incoming, stop } = await serve();
  try {
    const channelId = `zulip:${stream}`;
    await registered(host, channelId);
    await host.sendRequest(method.CHANNELS_OPEN, { channelId, type: 'zulip', address: {} });

    const question = await user.ok('POST', 'messages', { type: 'stream', to: stream, topic, content: 'is anyone there?' });
    const arrived = await until(
      () => incoming.find((m) => m.messageId === String(question.id)),
      `message ${question.id} at the host`,
    );
    assert.equal(arrived.channelId, channelId);
    assert.equal(arrived.threadId, topic);
    assert.match((arrived.content[0] as { text: string }).text, /is anyone there\?/);

    const published = (await host.sendRequest(method.CHANNELS_PUBLISH, {
      conversationId: 'contract',
      channelId,
      content: [{ type: 'text', text: 'here, answering' }],
    })) as { delivered: boolean; messageId?: string };
    assert.equal(published.delivered, true);
    const answer = await user.message(published.messageId!);
    assert.equal(answer.sender_id, botId);
    assert.equal(answer.display_recipient, stream);
    assert.equal(answer.subject, topic, `the answer landed in topic ${JSON.stringify(answer.subject)}, not the question's`);
    assert.equal(answer.content, 'here, answering');
  } finally {
    await stop();
  }
});

test('end to end: on a closed channel, the host\'s plain answer to a pushed mention lands in the topic it was renamed to', async () => {
  const stream = await newStream(env, 'e2e-moved');
  const botId = await bot.myId();
  const botName = (await bot.ok('GET', 'users/me')).full_name as string;
  const { host, pushed, stop } = await serve();
  try {
    const channelId = `zulip:${stream}`;
    await registered(host, channelId);

    const question = await user.ok('POST', 'messages', { type: 'stream', to: stream, topic: 'before', content: `@**${botName}** is anyone there?` });
    await until(() => pushed.find((p) => p.origin.messageId === String(question.id)), `the mention ${question.id} pushed to the host`);
    await user.ok('PATCH', `messages/${question.id}`, { topic: 'after', propagate_mode: 'change_all' });
    assert.equal((await user.message(question.id)).subject, 'after', 'Zulip renamed the topic');
    await until(() => pushed.find((p) => String(p.origin.messageId).startsWith('move:')), 'the move pushed to the host');

    const published = (await host.sendRequest(method.CHANNELS_PUBLISH, {
      conversationId: 'contract',
      channelId,
      content: [{ type: 'text', text: 'here, after the rename' }],
    })) as { delivered: boolean; messageId?: string };
    assert.equal(published.delivered, true);
    const answer = await user.message(published.messageId!);
    assert.equal(answer.sender_id, botId);
    assert.equal(answer.subject, 'after', `the answer landed in topic ${JSON.stringify(answer.subject)}, not the one its question was renamed to`);
  } finally {
    await stop();
  }
});

test('end to end: on a closed channel, after the bot\'s own move_messages rename, the host\'s plain answer lands in the new topic, and no moved line reaches the host', async () => {
  const stream = await newStream(env, 'e2e-tool-moved');
  const botName = (await bot.ok('GET', 'users/me')).full_name as string;
  const { host, pushed, stop } = await serve();
  try {
    const channelId = `zulip:${stream}`;
    await registered(host, channelId);

    const question = await user.ok('POST', 'messages', { type: 'stream', to: stream, topic: 'before', content: `@**${botName}** is anyone there?` });
    await until(() => pushed.find((p) => p.origin.messageId === String(question.id)), `the mention ${question.id} pushed to the host`);
    const called = (await host.sendRequest('tools/call', { name: 'move_messages', arguments: { message_id: question.id, topic: 'after', scope: 'all' } })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    assert.notEqual(called.isError, true, called.content[0]?.text);
    assert.equal(JSON.parse(called.content[0].text).topic, 'after');
    await user.ok('PATCH', `messages/${question.id}`, { content: `@**${botName}** is anyone there? (edited)` });
    await until(() => pushed.find((p) => String(p.origin.messageId).startsWith(`edit:${question.id}:`)), 'the edit after the move pushed to the host');

    const published = (await host.sendRequest(method.CHANNELS_PUBLISH, {
      conversationId: 'contract',
      channelId,
      content: [{ type: 'text', text: 'here, after the bot moved it' }],
    })) as { delivered: boolean; messageId?: string };
    assert.equal(published.delivered, true);
    assert.equal((await user.message(published.messageId!)).subject, 'after', 'the answer follows the bot\'s own rename');
    assert.deepEqual(pushed.filter((p) => String(p.origin.messageId).startsWith('move:')).map((p) => p.origin.messageId), [], 'no moved line for the bot\'s own move');
  } finally {
    await stop();
  }
});

for (const mode of ['compat', 'strict']) {
  test(`${mode} public tool contract: tagged receipt, reaction, edit link and foreign refusal`, async () => {
    const stream = await newStream(env, 'realm-ids');
    const { host, stop } = await serve({ ZULIP_ID_MODE: mode, ZULIP_REALM_TAG: 'contract' });
    const call = async (name: string, args: Record<string, unknown>) =>
      await host.sendRequest('tools/call', { name, arguments: args }) as { isError?: boolean; content: { text: string }[] };
    try {
      const sent = await call('send_message', { type: 'stream', to: stream, topic: 'tagged', content: 'tagged receipt' });
      assert.notEqual(sent.isError, true);
      const receipt = JSON.parse(sent.content[0].text);
      assert.match(receipt.id, /^contract:[0-9]+$/);
      const id = Number(receipt.id.split(':')[1]);
      const reaction = await call('add_reaction', { message_id: receipt.id, emoji_name: 'eyes' });
      assert.notEqual(reaction.isError, true, JSON.stringify(reaction));
      const edited = await call('edit_message', { message_id: receipt.id, content: `see [[msg:${receipt.id}]]` });
      assert.notEqual(edited.isError, true, JSON.stringify(edited));
      const before = await bot.message(id);
      assert.ok(before.content.includes(`/near/${id}`), before.content);
      const read = await bot.ok('GET', `messages/${id}`);
      assert.ok(read.message.reactions.some((r: any) => r.emoji_name === 'eyes'));
      for (const name of ['add_reaction', 'edit_message']) {
        const refused = await call(name, { message_id: `foreign:${id}`, emoji_name: 'warning', content: 'must not write' });
        assert.equal(refused.isError, true);
        assert.match(refused.content[0].text, /differs.*Nothing was written/);
      }
      const after = await bot.ok('GET', `messages/${id}`, { apply_markdown: false });
      assert.equal(after.message.content, before.content, 'foreign edit never wrote');
      assert.ok(!after.message.reactions.some((r: any) => r.emoji_name === 'warning'), 'foreign reaction never wrote');
    } finally { await stop(); }
  });
}

test('end to end: on a closed channel, an edit that adds the bot\'s mention to a plain message reaches the host as the message itself when the bot is subscribed, and the next edit as a line; when the bot isn\'t subscribed, Zulip sends the bot no event for it', async () => {
  const subscribed = await newStream(env, 'e2e-mention-added');
  const unsubscribed = uniqueName('e2e-mention-added-unsubscribed');
  await user.ok('POST', 'users/me/subscriptions', { subscriptions: [{ name: unsubscribed }], principals: [await user.myId()] });
  const botName = (await bot.ok('GET', 'users/me')).full_name as string;
  const { host, pushed, stop } = await serve();
  const idOf = (p: PushEventParams) => String((p.origin as { messageId?: unknown }).messageId);
  const about = (id: number) => pushed.filter((p) => idOf(p) === String(id) || idOf(p).startsWith(`edit:${id}:`));
  let queueId: string | null = null;
  try {
    const channelId = `zulip:${subscribed}`;
    await registered(host, channelId);
    await registered(host, `zulip:${unsubscribed}`);
    await host.sendRequest(method.CHANNELS_OPEN, { channelId, type: 'zulip', address: {} });
    await host.sendRequest(method.CHANNELS_CLOSE, { channelId });

    const plain = await user.ok('POST', 'messages', { type: 'stream', to: subscribed, topic: 'deploys', content: 'ship it' });
    await until(async () => {
      const missed = (await host.sendRequest('tools/call', { name: 'channel_missed', arguments: { channel: channelId } })) as { content: { text: string }[] };
      return JSON.parse(missed.content[0].text).talliedThroughMessageId === plain.id ? true : undefined;
    }, `message ${plain.id} let go on the closed channel`);
    await user.ok('PATCH', `messages/${plain.id}`, { content: `@**${botName}** ship it` });
    const edit = await until(() => about(plain.id)[0], `the edit of ${plain.id} pushed to the host`);
    assert.equal(idOf(edit), String(plain.id), 'the message itself, and not a line about it');
    assert.deepEqual(edit.tags, ['chat:mention', 'chat:from-human']);
    assert.match(edit.eventId, new RegExp(`^zulip_edit_${plain.id}_`));
    assert.equal('change' in (edit.origin as object), false);
    assert.match((edit.payload.content[0] as { text: string }).text, /ship it \(edited\)$/);
    await user.ok('PATCH', `messages/${plain.id}`, { content: `@**${botName}** ship it today` });
    const second = await until(() => about(plain.id)[1], `the second edit of ${plain.id} pushed to the host`);
    assert.match(idOf(second), new RegExp(`^edit:${plain.id}:`), 'the next edit is a line about the message');

    const queue = await bot.ok('POST', 'register', {
      event_types: ['message', 'update_message'],
      all_public_streams: true,
      apply_markdown: false,
      client_capabilities: { notification_settings_null: false, bulk_message_deletion: true },
    });
    queueId = queue.queue_id;
    const unseen = await user.ok('POST', 'messages', { type: 'stream', to: unsubscribed, topic: 'deploys', content: 'ship it' });
    await user.ok('PATCH', `messages/${unseen.id}`, { content: `@**${botName}** ship it` });
    const later = await user.ok('POST', 'messages', { type: 'stream', to: unsubscribed, topic: 'deploys', content: `@**${botName}** still there?` });
    const events: { id: number; type: string; message_id?: number; message?: { id: number } }[] = [];
    let lastEventId: number = queue.last_event_id;
    await until(async () => {
      const got = await bot.ok('GET', 'events', { queue_id: queue.queue_id, last_event_id: lastEventId, dont_block: true });
      for (const e of got.events) {
        lastEventId = Math.max(lastEventId, e.id);
        events.push(e);
      }
      return events.some((e) => e.type === 'message' && e.message?.id === later.id) ? true : undefined;
    }, `the later mention ${later.id} in the bot's own event queue`);
    assert.ok(events.some((e) => e.type === 'message' && e.message?.id === unseen.id), 'the bot\'s queue has the plain message');
    assert.deepEqual(events.filter((e) => e.type === 'update_message' && e.message_id === unseen.id), [], 'Zulip sends no event for the edit that adds the mention');
    await until(() => pushed.find((p) => idOf(p) === String(later.id)), `the later mention ${later.id} pushed to the host`);
    assert.deepEqual(about(unseen.id), [], 'and the host gets nothing for it');
  } finally {
    if (queueId !== null) await bot.call('DELETE', 'events', { queue_id: queueId });
    await stop();
  }
});

test('end to end: a poll sent with send_poll takes a second user\'s vote, which is pushed to the host, and the bot\'s own, which isn\'t; get_poll_results reads both', async () => {
  const stream = await newStream(env, 'e2e-poll');
  const [botId, userId] = [await bot.myId(), await user.myId()];
  const { host, pushed, stop } = await serve({ ZULIP_POLLS: '1' });
  const votes = () => pushed.map((p) => p.origin as Record<string, unknown>).filter((o) => o.pollVote === true);
  const votedBy = async (pollId: number) => {
    const read = await callTool(host, 'get_poll_results', { message_id: pollId });
    assert.equal(read.refused, false, read.text);
    const { question, options } = JSON.parse(read.text) as { question: string; options: { key: string; text: string; count: number; voters: { id: number }[] }[] };
    assert.equal(question, 'Ship it?');
    for (const o of options) assert.equal(o.count, o.voters.length);
    return options.map((o) => [o.key, o.text, o.voters.map((v) => v.id)]);
  };
  try {
    await registered(host, `zulip:${stream}`);
    const sent = await callTool(host, 'send_poll', { type: 'stream', to: stream, topic: 'release', question: 'Ship it?', options: ['Yes', 'Not yet'] });
    assert.equal(sent.refused, false, sent.text);
    const pollId = JSON.parse(sent.text).id as number;
    assert.deepEqual(await votedBy(pollId), [['canned,0', 'Yes', []], ['canned,1', 'Not yet', []]], 'Zulip made the message a poll');

    const vote = (value: 1 | -1) => user.ok('POST', 'submessage', { message_id: pollId, msg_type: 'widget', content: JSON.stringify({ type: 'vote', key: 'canned,0', vote: value }) });
    await vote(1);
    const heard = await until(() => votes().find((o) => o.action === 'vote'), 'the second user\'s vote pushed to the host');
    assert.deepEqual([heard.pollMessageId, heard.optionText, heard.voterId, heard.topic], [pollId, 'Yes', userId, 'release']);
    assert.deepEqual(await votedBy(pollId), [['canned,0', 'Yes', [userId]], ['canned,1', 'Not yet', []]]);

    const own = await callTool(host, 'vote_poll', { message_id: pollId, option: 'Not yet' });
    assert.equal(own.refused, false, own.text);
    assert.deepEqual(await votedBy(pollId), [['canned,0', 'Yes', [userId]], ['canned,1', 'Not yet', [botId]]]);

    await vote(-1);
    await until(() => votes().find((o) => o.action === 'unvote'), 'the second user\'s withdrawn vote pushed to the host');
    assert.deepEqual(votes().map((o) => [o.voterId, o.action]), [[userId, 'vote'], [userId, 'unvote']], 'nothing for the bot\'s own vote');
    assert.deepEqual(await votedBy(pollId), [['canned,0', 'Yes', []], ['canned,1', 'Not yet', [botId]]]);
  } finally {
    await stop();
  }
});

test('end to end: in subscribed mode the host hears and reads the stream the bot is subscribed to, and nothing of a public one it isn\'t, not even a mention', async () => {
  const given = await newStream(env, 'e2e-given');
  const other = uniqueName('e2e-not-given');
  await user.ok('POST', 'users/me/subscriptions', { subscriptions: [{ name: other }], principals: [await user.myId()] });
  const botName = (await bot.ok('GET', 'users/me')).full_name as string;
  const { host, incoming, pushed, stop } = await serve({ ZULIP_STREAMS_MODE: 'subscribed' });
  try {
    await registered(host, `zulip:${given}`);
    const hidden = await user.ok('POST', 'messages', { type: 'stream', to: other, topic: 'secret topic', content: `@**${botName}** secret text` });
    const shown = await user.ok('POST', 'messages', { type: 'stream', to: given, topic: 'here', content: `@**${botName}** open text` });
    await until(() => pushed.find((p) => p.origin.messageId === String(shown.id)), `the mention ${shown.id} pushed to the host`);
    await readsHistory(host, given, 'open text');

    assert.ok((await bot.message(hidden.id)).content.includes('secret text'), 'Zulip itself lets the bot read the message');
    await historyRefused(host, other, 'secret text');
    const around = await callTool(host, 'fetch_around', { message_id: hidden.id });
    assert.equal(around.refused, true, around.text);
    assert.match(around.text, NOT_GIVEN);
    const listed = await callTool(host, 'list_streams', { verbose: true });
    const channels = await host.sendRequest(method.CHANNELS_LIST);
    assert.ok(listed.text.includes(given) && JSON.stringify(channels).includes(given));
    assert.doesNotMatch(JSON.stringify([around, listed, channels, incoming, pushed]), new RegExp(`${other}|secret`));
  } finally {
    await stop();
  }
});

for (const closed of [false, true]) {
  test(`end to end: in subscribed mode a ${closed ? 'private' : 'public'} stream the bot is added to while running opens to the host, closes when the bot is removed, and opens again without what was said between`, async () => {
    const [botId, userId] = [await bot.myId(), await user.myId()];
    const stream = uniqueName('e2e-given-later');
    const channelId = `zulip:${stream}`;
    const subscribe = (principals: number[]) => user.ok('POST', 'users/me/subscriptions', { subscriptions: [{ name: stream }], principals, invite_only: closed });
    const botName = (await bot.ok('GET', 'users/me')).full_name as string;
    const say = async (content: string) => (await user.ok('POST', 'messages', { type: 'stream', to: stream, topic: 'here', content: `@**${botName}** ${content}` })).id as number;
    const { host, pushed, stop } = await serve({ ZULIP_STREAMS_MODE: 'subscribed' });
    const reached = (id: number) => until(() => pushed.find((p) => p.origin.messageId === String(id)), `the mention ${id} pushed to the host`);
    try {
      await subscribe([userId]);
      await say('before it was given');
      await historyRefused(host, stream, 'before it was given');

      await subscribe([botId]);
      await registered(host, channelId);
      await reached(await say('while it was given'));
      await readsHistory(host, stream, 'while it was given');

      await user.ok('DELETE', 'users/me/subscriptions', { subscriptions: [stream], principals: [botId] });
      await unregistered(host, channelId);
      const between = await say('after it was taken away');
      await historyRefused(host, stream, 'after it was taken away');

      await subscribe([botId]);
      await registered(host, channelId);
      await reached(await say('given again'));
      await readsHistory(host, stream, 'given again');
      assert.equal(pushed.some((p) => p.origin.messageId === String(between)), false, 'what was said between is not delivered');
    } finally {
      await stop();
    }
  });
}

test('end to end: in subscribed mode listen opens a public stream to the host, and unlisten closes it', async () => {
  const stream = uniqueName('e2e-listen');
  const channelId = `zulip:${stream}`;
  await user.ok('POST', 'users/me/subscriptions', { subscriptions: [{ name: stream }], principals: [await user.myId()] });
  await user.ok('POST', 'messages', { type: 'stream', to: stream, topic: 'here', content: 'already said' });
  const { host, stop } = await serve({ ZULIP_STREAMS_MODE: 'subscribed' });
  try {
    await historyRefused(host, stream, 'already said');
    const listening = await callTool(host, 'listen', { channels: [stream] });
    assert.equal(listening.refused, false, listening.text);
    await registered(host, channelId);
    await readsHistory(host, stream, 'already said');
    const left = await callTool(host, 'unlisten', { channels: [stream] });
    assert.equal(left.refused, false, left.text);
    assert.deepEqual(JSON.parse(left.text).removed, [stream]);
    await historyRefused(host, stream, 'already said');
    await unregistered(host, channelId);
  } finally {
    await stop();
  }
});
