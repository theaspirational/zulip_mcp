import { AgentTextError } from './refusals.js';
import type { ZulipApi } from './zulip-api.js';
import type { ZulipRawMessage } from './history.js';

export interface WidgetSubmessage {
  id: number;
  message_id?: number;
  sender_id: number;
  msg_type: string;
  content: string;
}

export interface PollOption {
  key: string;
  text: string;
  voters: Set<number>;
}

export interface PollState {
  question: string;
  options: Map<string, PollOption>;
}

// https://github.com/zulip/zulip/blob/12.3/zerver/lib/validator.py
export type PollUpdate =
  | { type: 'init'; question: string; options: string[] }
  | { type: 'question'; question: string }
  | { type: 'new_option'; key: string; text: string }
  | { type: 'vote'; key: string; voterId: number; action: 'vote' | 'unvote' };

export const POLL_LIMITS = { options: 100, text: 2000, voters: 1000, content: 1_000_000, lookups: 20 } as const;
export const POLL_READ_TIMEOUT_MS = 3000;
const LOOKUP_REFILL_MS = 3000;
const USERS_WAIT_MS = 1000;
const USERS_TTL_MS = 60_000;

const positiveId = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0;
const limited = (text: string) => text.slice(0, POLL_LIMITS.text);

export function pollsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ZULIP_POLLS === '1';
}

export function parsePollSubmessage(s: WidgetSubmessage): PollUpdate | null {
  if (!s || s.msg_type !== 'widget' || !positiveId(s.sender_id)) return null;
  if (typeof s.content !== 'string' || s.content.length > POLL_LIMITS.content) return null;
  let c: any;
  try { c = JSON.parse(s.content); } catch { return null; }
  if (!c || typeof c !== 'object') return null;
  if (c.widget_type === 'poll' && typeof c.extra_data?.question === 'string' && Array.isArray(c.extra_data.options)) {
    const options: unknown[] = c.extra_data.options.slice(0, POLL_LIMITS.options);
    if (!options.every((o): o is string => typeof o === 'string')) return null;
    return { type: 'init', question: limited(c.extra_data.question), options: options.map(limited) };
  }
  if (c.type === 'question' && typeof c.question === 'string') return { type: 'question', question: limited(c.question) };
  if (c.type === 'new_option' && typeof c.option === 'string' && Number.isSafeInteger(c.idx) && c.idx >= 0 && c.idx <= 1000) {
    return { type: 'new_option', key: `${s.sender_id},${c.idx}`, text: limited(c.option) };
  }
  if (c.type === 'vote' && typeof c.key === 'string' && /^(canned|[1-9]\d*),\d+$/.test(c.key) && (c.vote === 1 || c.vote === -1)) {
    return { type: 'vote', key: c.key, voterId: s.sender_id, action: c.vote === 1 ? 'vote' : 'unvote' };
  }
  return null;
}

export function applyPollUpdate(state: PollState | null, update: PollUpdate | null): PollState | null {
  if (!update) return state;
  if (update.type === 'init') {
    return state ?? {
      question: update.question,
      options: new Map(update.options.map((text, i) => [`canned,${i}`, { key: `canned,${i}`, text, voters: new Set<number>() }])),
    };
  }
  if (!state) return null;
  if (update.type === 'question') {
    state.question = update.question;
  } else if (update.type === 'new_option') {
    if (!state.options.has(update.key) && state.options.size < POLL_LIMITS.options) {
      state.options.set(update.key, { key: update.key, text: update.text, voters: new Set() });
    }
  } else {
    const voters = state.options.get(update.key)?.voters;
    if (update.action === 'unvote') voters?.delete(update.voterId);
    else if (voters && voters.size < POLL_LIMITS.voters) voters.add(update.voterId);
  }
  return state;
}

export function reconstructPoll(submessages: unknown, onlyVoterId?: number): PollState | null {
  if (!Array.isArray(submessages)) return null;
  let state: PollState | null = null;
  for (const s of (submessages as WidgetSubmessage[]).filter((s) => s && positiveId(s.id)).sort((a, b) => a.id - b.id)) {
    const update = parsePollSubmessage(s);
    if (onlyVoterId !== undefined && update?.type === 'vote' && update.voterId !== onlyVoterId) continue;
    state = applyPollUpdate(state, update);
  }
  return state;
}

export function resolvePollOption(state: PollState, value: unknown): PollOption {
  if (typeof value !== 'string' || !value) throw new AgentTextError('option must be a nonempty option key or exact text');
  const matches = [...state.options.values()].filter((o) => o.key === value || o.text === value);
  if (matches.length === 0) throw new AgentTextError('unknown poll option; use a key or exact text from get_poll_results');
  if (matches.length > 1) throw new AgentTextError('ambiguous poll option; use an unambiguous key from get_poll_results');
  return matches[0];
}

export function pollContent(question: unknown, options: unknown): string {
  const line = (text: unknown) => typeof text === 'string' && text.trim() !== '' && !/[\r\n]/.test(text);
  if (!line(question)) throw new AgentTextError('question must be a nonempty single line');
  if (!Array.isArray(options) || options.length < 2 || !options.every(line)) {
    throw new AgentTextError('options must contain at least two nonempty single-line strings');
  }
  return `/poll ${question}\n${options.join('\n')}`;
}

export function pollResults(messageId: number, state: PollState, nameOf: (userId: number) => string | undefined) {
  return {
    message_id: messageId,
    question: state.question,
    options: [...state.options.values()].map((o) => ({
      key: o.key,
      text: o.text,
      count: o.voters.size,
      voters: [...o.voters].sort((a, b) => a - b).map((id) => ({ id, name: nameOf(id) ?? `user ${id}` })),
    })),
  };
}

export class PollReadTimeout extends Error {}

export async function within<T>(read: Promise<T>, ms = POLL_READ_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([read, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PollReadTimeout(`no answer within ${ms} ms`)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export class PollLookups {
  private inFlight = 0;
  private tokens: number = POLL_LIMITS.lookups;
  private refilledAt: number;

  constructor(private readonly now: () => number = Date.now) {
    this.refilledAt = now();
  }

  async message(api: ZulipApi, id: number): Promise<ZulipRawMessage> {
    const now = this.now();
    this.tokens = Math.min(POLL_LIMITS.lookups, this.tokens + Math.max(0, now - this.refilledAt) / LOOKUP_REFILL_MS);
    this.refilledAt = now;
    if (this.inFlight >= POLL_LIMITS.lookups || this.tokens < 1) throw new Error('too many poll votes at once');
    this.tokens--;
    this.inFlight++;
    const read = api.request<{ message?: ZulipRawMessage }>('GET', `/messages/${id}`, `message ${id}`, { apply_markdown: false }, { timeoutMs: POLL_READ_TIMEOUT_MS })
      .finally(() => { this.inFlight--; });
    const { message } = await within(read);
    if (message?.id !== id || !positiveId(message.sender_id)) throw new Error('the answer carried no such message');
    return message;
  }
}

export interface PollUser {
  name: string;
  email: string;
}

export class PollUsers {
  private known = new Map<number, PollUser>();
  private readAt = -Infinity;
  private reading: Promise<void> | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  async find(api: ZulipApi, id: number): Promise<PollUser | undefined> {
    if (!this.known.has(id) && (this.reading !== null || this.now() - this.readAt >= USERS_TTL_MS)) {
      this.reading ??= this.read(api).finally(() => { this.reading = null; });
      await within(this.reading, USERS_WAIT_MS).catch(() => undefined);
    }
    return this.known.get(id);
  }

  private async read(api: ZulipApi): Promise<void> {
    this.readAt = this.now();
    try {
      const { members } = await api.request<{ members?: any[] }>('GET', '/users', 'listing users', {}, { timeoutMs: POLL_READ_TIMEOUT_MS });
      this.known = new Map((members ?? []).filter((u) => positiveId(u?.user_id) && typeof u.full_name === 'string')
        .map((u) => [u.user_id, { name: u.full_name, email: typeof u.email === 'string' ? u.email : '' }]));
    } catch (err) {
      console.error('[zulip-mcp] could not read the user names for a poll vote:', (err as Error).message);
    }
  }
}
