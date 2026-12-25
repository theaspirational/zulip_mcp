import test from 'node:test';
import assert from 'node:assert/strict';
import { SendRefused } from '../src/outgoing.ts';
import { AgentTextError, StreamPolicyError } from '../src/refusals.ts';
import { OPERATION_REFUSED, READ_REFUSED, subscribedError } from '../src/tool-errors.ts';
import { ZulipNoAnswer } from '../src/zulip-api.ts';
import { liveServer, rawMessage, turn } from './live-server.ts';

type Live = Awaited<ReturnType<typeof liveServer>>;
const scoped = (t: any, options: Parameters<typeof liveServer>[1] = {}) => liveServer(t, { ...options, env: { ZULIP_STREAMS_MODE: 'subscribed' } });
const call = async (f: Live, name: string, args: Record<string, unknown>) => {
  const result = await (f.server as any).callTool(name, args);
  return { refused: result.isError === true, text: result.content[0].text as string };
};
const toGeneral = (content: string) => ({ type: 'stream', to: 'general', topic: 'neutral', content });
const posts = (f: Live) => f.calls.filter((c) => c.method === 'POST' && c.path === '/messages').length;

test('a token that is no message id says so and how to escape it, and nothing is sent', async (t) => {
  const f = await scoped(t, { mode: 'compat' });
  for (const content of ['[[msg:not-a-number]]', '[[msg:]]']) {
    const { refused, text } = await call(f, 'send_message', toGeneral(content));
    assert.ok(refused);
    assert.match(text, /positive/);
    assert.doesNotMatch(text, /subscribed-stream policy/);
  }
  assert.equal(posts(f), 0);
  assert.equal((await call(f, 'send_message', toGeneral('\\[[msg:not-a-number]]'))).refused, false);
  assert.equal(posts(f), 1);
});

test('a link or a reply to a message of a stream not given refuses the send as policy, without details', async (t) => {
  const f = await scoped(t);
  f.unsubscribe(13);
  f.setCurrent(rawMessage(8, 13, { subject: 'secret' }));
  for (const args of [toGeneral('[[msg:alpha:8]]'), { reply_to: 'alpha:8', content: 'hello' }]) {
    assert.deepEqual(await call(f, 'send_message', args), { refused: true, text: OPERATION_REFUSED });
  }
  assert.deepEqual(await call(f, 'fetch_history', { channel: 'other' }), { refused: true, text: OPERATION_REFUSED });
  assert.equal(posts(f), 0);
});

test('mistakes in the call stay readable; a refusal by Zulip shows its code and status only', async (t) => {
  let refusal: any = { result: 'error', code: 'BAD_REQUEST', msg: 'stream 987 secret topic' };
  const f = await scoped(t, { routes: {
    'GET /messages/:id': () => { if (refusal instanceof Error) throw refusal; return refusal ?? { result: 'success', message: rawMessage() }; },
    'POST /messages': () => { if (refusal instanceof Error) throw refusal; return refusal; },
  } });
  assert.match((await call(f, 'send_message', {})).text, /type and to are required/);
  assert.match((await call(f, 'send_message', { type: 'stream', to: 'general', content: 'x' })).text, /topic is required/);
  assert.match((await call(f, 'fetch_around', { message_id: 'alpha:x' })).text, /message_id/);
  assert.match((await call(f, 'nonsense', {})).text, /Unknown tool/);
  for (const [name, args] of [['send_message', { reply_to: 'alpha:7', content: 'x' }], ['fetch_around', { message_id: 'alpha:7' }], ['send_message', toGeneral('x')]] as const) {
    const { text } = await call(f, name, args);
    assert.match(text, /BAD_REQUEST; HTTP 400/, `${name}: ${text}`);
    assert.doesNotMatch(text, /987|secret/);
  }
  refusal = new Error('secret 987');
  const { text } = await call(f, 'send_message', toGeneral('x'));
  assert.doesNotMatch(text, /987|secret/);
});

test('a send that stopped after some parts still says which were posted', async (t) => {
  let sent = 0;
  const f = await scoped(t, { routes: { 'POST /messages': () => (sent++ === 0 ? { result: 'success', id: 200 } : { result: 'error', code: 'BAD_REQUEST', msg: 'secret' }) } });
  const { text } = await call(f, 'send_message', toGeneral('word '.repeat(4000)));
  assert.match(text, /Posted as message alpha:200 \(part 1\)/);
  assert.match(text, /BAD_REQUEST/);
  assert.doesNotMatch(text, /secret/);
});

test('an answer withheld at the end of a call says whether something had been written', async (t) => {
  const f = await scoped(t);
  const withheld = async (write: boolean) => {
    (f.server as any).callGranted = async () => {
      f.gate.assert(12);
      if (write) await f.gate.api(f.api).request('POST', '/messages', 'sending', {});
      f.unsubscribe(12);
      f.subscribe(12);
      return { content: [{ type: 'text', text: 'withhold this' }] };
    };
    return (await call(f, 'fetch_history', { channel: 'general' })).text;
  };
  assert.equal(await withheld(false), READ_REFUSED);
  await turn();
  const after = await withheld(true);
  assert.ok(after.startsWith(READ_REFUSED));
  assert.match(after, /accepted a write/);
});

test('policy refusals are found in wrapped errors and cycles, and unknown text is never shown', () => {
  const policy = new StreamPolicyError();
  assert.equal(subscribedError(new Error('secret', { cause: new Error('secret', { cause: policy }) })), OPERATION_REFUSED);
  assert.equal(subscribedError({ error: { originalError: { innerError: policy } } }, READ_REFUSED), READ_REFUSED);
  const cycle: any = new Error('secret');
  cycle.cause = { error: cycle };
  assert.equal(subscribedError(cycle), 'Error: internal error');
  assert.equal(subscribedError('secret'), 'Error: internal error');
  assert.equal(subscribedError(new AgentTextError('message_id must be a positive integer')), 'Error: message_id must be a positive integer');
  assert.equal(subscribedError(new SendRefused({ result: 'error', code: 'secret stuff', msg: 'secret' } as any)).includes('secret'), false);
  for (const kind of ['network', 'timeout'] as const) {
    const text = subscribedError(new ZulipNoAnswer(kind, 'GET', '/messages/7', false, `Zulip gave no answer (${kind}).`));
    assert.match(text, new RegExp(kind));
  }
});
