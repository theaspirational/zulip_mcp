import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { method } from '@animalabs/mcpl-core';
import { streamKey } from '../src/channel-key.ts';
import { FiltersPlane } from '../src/filters.ts';
import { MessageIds } from '../src/message-ids.ts';
import { ZulipEventLoop } from '../src/platforms/zulip-events.ts';
import { ZulipAdapter } from '../src/platforms/zulip.ts';
import { ZulipMcplServer } from '../src/server.ts';
import { StreamDirectory } from '../src/stream-directory.ts';
import { StreamReadGate } from '../src/stream-read-gate.ts';
import { ZulipToolRuntime } from '../src/tool-runtime.ts';
import { standInApi } from './zulip-stand-in.ts';

export const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve: (value: T) => resolve(value) };
}

export const STREAMS = [{ stream_id: 12, name: 'general' }, { stream_id: 13, name: 'other' }];
export const NAMES: Record<number, string> = { 12: 'general', 13: 'other' };

const widget = (id: number, sender_id: number, value: unknown) => ({ id, message_id: 77, sender_id, msg_type: 'widget', content: JSON.stringify(value) });
export const pollInit = widget(1, 1, { widget_type: 'poll', extra_data: { question: 'Ready?', options: ['Yes', 'Wait'] } });
export const pollVote = (id = 2, vote = 1, sender = 9) => widget(id, sender, { type: 'vote', key: 'canned,0', vote });

export const rawMessage = (id = 77, stream_id = 12, extra: Record<string, unknown> = {}) => ({
  id, stream_id, type: 'stream', display_recipient: NAMES[stream_id], subject: 'topic', content: 'hello',
  sender_id: 9, sender_full_name: 'Human', sender_email: 'human@example.invalid', timestamp: 1700000000, ...extra,
});
export const rawPoll = (stream_id = 12, extra: Record<string, unknown> = {}) =>
  rawMessage(77, stream_id, { sender_id: 1, sender_full_name: 'Bot', sender_email: 'bot@example.invalid', submessages: [pollInit], ...extra });

export interface LiveOptions {
  env?: NodeJS.ProcessEnv;
  open?: boolean;
  polls?: boolean;
  mode?: 'legacy' | 'compat' | 'strict';
  routes?: Record<string, unknown>;
  stateDir?: string;
}

export async function liveServer(t: TestContext, { env = {}, open = true, polls = true, mode = 'strict', routes = {}, stateDir }: LiveOptions = {}) {
  const dir = stateDir ?? mkdtempSync(join(tmpdir(), 'live-server-'));
  if (stateDir === undefined) t.after(() => rmSync(dir, { recursive: true, force: true }));
  let current: any = rawPoll();
  let history: any[] = [];
  let hooks: any[] = [];
  let loop: any;
  t.mock.method(ZulipEventLoop.prototype, 'start', async function (this: unknown, ...args: any[]) { hooks = args; loop = this; });
  const { api, calls } = standInApi({
    'GET /users/me/subscriptions': { result: 'success', subscriptions: STREAMS },
    'GET /streams': { result: 'success', streams: STREAMS },
    'GET /messages': () => ({ result: 'success', messages: history, found_newest: true, found_oldest: true }),
    'GET /messages/:id': () => ({ result: 'success', message: current }),
    'GET /users': { result: 'success', members: [{ user_id: 9, full_name: 'Human', email: 'human@example.invalid' }] },
    'GET /get_stream_id': (p: any) => ({ result: 'success', stream_id: STREAMS.find((s) => s.name === p.stream)!.stream_id }),
    'GET /users/me/:id/topics': { result: 'success', topics: [{ name: 'topic', max_id: 77 }] },
    'POST /users/me/subscriptions': { result: 'success', subscribed: {}, already_subscribed: {} },
    'POST /messages': { result: 'success', id: 200 },
    'POST /submessage': { result: 'success' },
    'PATCH /messages/:id': (p: any) => {
      current = { ...current, subject: p.topic ?? current.subject, stream_id: p.stream_id ?? current.stream_id };
      return { result: 'success' };
    },
    ...routes,
  });
  const filters = new FiltersPlane(join(dir, 'filters.json'), env);
  const directory = new StreamDirectory();
  directory.list(STREAMS);
  const messageIds = new MessageIds('alpha', mode);
  const identity = { selfUserId: 1, sessionId: 'test' };
  const gate = env.ZULIP_STREAMS_MODE === 'subscribed' ? new StreamReadGate(filters, directory) : undefined;
  gate?.subscriptions.adopt(STREAMS);
  const adapter = new ZulipAdapter(api, identity, { directory, filters, messageIds, polls, gate });
  const tools = new ZulipToolRuntime({ api, ...identity, realm: 'https://alpha.example.invalid', authHeader: '' } as any, dir, { messageIds, polls, gate });
  const server = new ZulipMcplServer(adapter, tools, {
    serverInfo: { name: 'test', version: '1' }, directory, filters, messageIds, gate, stateDir: null, batchWindowMs: 100_000,
  });
  server.grant.apply({ effectiveCapabilities: ['tools', 'pushEvents', 'channels.*', 'contextHooks.beforeInference.inject.*'] } as any);
  const incoming: any[] = [];
  const pushed: any[] = [];
  const changed: any[] = [];
  let answerIncoming: (() => Promise<any>) | undefined;
  const conn = {
    isClosed: false,
    sendRequest: async (name: string, params: any) => {
      if (name === method.CHANNELS_INCOMING) {
        incoming.push(...params.messages);
        return answerIncoming ? answerIncoming() : { results: params.messages.map((m: any) => ({ messageId: m.messageId, accepted: true })) };
      }
      if (name === method.PUSH_EVENT) {
        pushed.push(params);
        return { accepted: true };
      }
      changed.push(params);
      return { results: (params.channels ?? params.added ?? []).map((c: any) => ({ id: c.id, accepted: true })) };
    },
  };
  Object.assign(server, { conn, mcplActive: true, lanes: (server as any).makeLanes() });
  await server.channelManager.registerChannels();
  if (open) for (const s of STREAMS) server.channelManager.markOpen(`zulip:${s.name}`);
  if (gate) (server as any).shownIds = (server as any).allowedIds();
  (server as any).startEvents();
  const lanes = (server as any).lanes;
  const releases: (() => void)[] = [];
  t.after(async () => {
    for (const release of releases) release();
    await server.shutdown();
    filters.stop();
  });
  const subscription = (op: 'add' | 'remove', ids: number[]) => loop.options.membership.onEvent(
    { op, subscriptions: STREAMS.filter((s) => ids.includes(s.stream_id)) });
  const message = (raw: any, flags: string[] = []) => hooks[1](null, raw, flags);
  message(rawPoll());
  await lanes.quiet();
  return {
    server, adapter, tools, filters, directory, gate: gate!, api, calls, incoming, pushed, changed, lanes, message,
    get loop() { return loop; },
    get hooks() { return hooks; },
    vote: (id?: number, value?: number, sender?: number) => hooks[5](pollVote(id, value, sender)),
    subscribe: (...ids: number[]) => subscription('add', ids),
    unsubscribe: (...ids: number[]) => subscription('remove', ids),
    setCurrent: (raw: any) => { current = raw; },
    setHistory: (raws: any[]) => { history = raws; },
    answerIncoming: (answer: () => Promise<any>) => { answerIncoming = answer; },
    hold: async (streamId: number) => {
      const held = deferred();
      releases.push(() => held.resolve());
      lanes.lane(streamKey(streamId)).enterRead(async () => { await held.promise; });
      await turn();
      return () => held.resolve();
    },
    reads: (path: string) => calls.filter((c) => c.method === 'GET' && c.path === path).length,
    flush: async () => {
      await lanes.quiet();
      await server.channelManager.flush();
      await lanes.quiet();
    },
  };
}
