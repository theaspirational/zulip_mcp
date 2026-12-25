import { AsyncLocalStorage } from 'node:async_hooks';
import type { FiltersPlane } from './filters.js';
import type { StreamDirectory } from './stream-directory.js';
import { StreamPolicyError } from './refusals.js';
import type { Subscriptions } from './subscriptions.js';
import { withoutRefusalText, isRefusal, type Method, type RequestOptions, type ZulipApi } from './zulip-api.js';

export type ReadStamp = readonly (readonly [streamId: number, epoch: number])[];

interface Scope {
  reads: Map<number, number>;
  wrote: boolean;
}

const MESSAGE = /^\/messages\/\d+$/;
const STREAM = /^\/streams\/(\d+)$/;
const TOPICS = /^\/users\/me\/(\d+)\/topics$/;
const STREAMLESS_READS = new Set(['/users', '/users/me', '/realm/emoji']);

export class StreamReadGate {
  private readonly scopes = new AsyncLocalStorage<Scope>();
  private clock = 0;
  private everKnown = false;
  private batching = 0;
  private readonly freshSince = new Map<number, number>();
  private readonly givenSince = new Map<number, number>();
  private listeners: (() => void)[] = [];

  constructor(
    private readonly plane: Pick<FiltersPlane, 'subscriptions' | 'streamGiven' | 'streamAllowed' | 'onChange'>,
    private readonly directory: StreamDirectory,
  ) {
    plane.subscriptions.onChange(() => this.policyChanged());
    plane.onChange(() => this.policyChanged());
  }

  get subscriptions(): Subscriptions {
    return this.plane.subscriptions;
  }

  get known(): boolean {
    return this.plane.subscriptions.known;
  }

  onChange(listener: () => void): void {
    this.listeners.push(listener);
  }

  policyChanged(): void {
    if (this.batching > 0) return;
    this.clock++;
    if (this.known) {
      const since = this.everKnown ? this.clock : 0;
      for (const id of new Set([...this.directory.ids(), ...this.freshSince.keys(), ...this.givenSince.keys()])) {
        for (const [held, now] of [[this.freshSince, this.permits(id)], [this.givenSince, this.given(id)]] as const) {
          if (!now) held.delete(id);
          else if (!held.has(id)) held.set(id, since);
        }
      }
      this.everKnown = true;
    }
    for (const listener of this.listeners) listener();
  }

  atOnce(change: () => void): void {
    this.batching++;
    try {
      change();
    } finally {
      this.batching--;
      this.policyChanged();
    }
  }

  private permits(id: number): boolean {
    const name = this.directory.nameOf(id);
    return this.known && name !== undefined && this.plane.streamAllowed(name, id);
  }

  allowed(id: number | null | undefined): boolean {
    return id !== null && id !== undefined && this.freshSince.has(id) && this.permits(id);
  }

  given(id: number | null | undefined): boolean {
    const name = id === null || id === undefined ? undefined : this.directory.nameOf(id);
    return this.known && name !== undefined && this.plane.streamGiven(name, id!);
  }

  withdrawn(id: number): boolean {
    return this.known && this.directory.isFilled && !this.given(id);
  }

  checkpoint(): number {
    return this.clock;
  }

  stampOf(ids: readonly number[], epoch = this.clock): ReadStamp {
    return ids.map((id) => [id, epoch] as const);
  }

  fresh(id: number | null | undefined, epoch = this.clock): boolean {
    return this.allowed(id) && this.freshSince.get(id!)! <= epoch;
  }

  holds(stamp: ReadStamp | undefined): boolean {
    return (stamp ?? []).every(([id, epoch]) => this.fresh(id, epoch));
  }

  survives(id: number, epoch = this.clock): boolean {
    return (this.givenSince.get(id) ?? Infinity) <= epoch;
  }

  requireKnown(): void {
    if (!this.known) throw new StreamPolicyError('unknown state');
  }

  assert(id: number | null | undefined, epoch = this.clock): void {
    if (!this.allowed(id)) throw new StreamPolicyError(this.known ? undefined : 'unknown state');
    const reads = this.scopes.getStore()?.reads;
    const first = Math.min(reads?.get(id!) ?? epoch, epoch);
    if (!this.fresh(id, first)) throw new StreamPolicyError('revoked snapshot');
    reads?.set(id!, first);
  }

  assertStamp(stamp: ReadStamp | undefined): void {
    for (const [id, epoch] of stamp ?? []) this.assert(id, epoch);
  }

  assertKept(stamp: ReadStamp | undefined): void {
    for (const [id, epoch] of stamp ?? []) {
      this.assert(id);
      if (!this.survives(id, epoch)) throw new StreamPolicyError('revoked snapshot');
    }
  }

  idOf(name: string): number | undefined {
    return this.directory.idOf(name);
  }

  named(name: string): number {
    this.requireKnown();
    const id = this.idOf(name);
    this.assert(id);
    return id!;
  }

  stamp(): ReadStamp {
    return [...(this.scopes.getStore()?.reads ?? [])];
  }

  recheck(): void {
    const scope = this.scopes.getStore();
    if (scope && ![...scope.reads].every(([id, epoch]) => this.fresh(id, epoch))) throw new StreamPolicyError(this.known ? 'revoked snapshot' : 'unknown state', scope.wrote);
  }

  run<T>(read: () => Promise<T>): Promise<T> {
    const parent = this.scopes.getStore();
    const scope: Scope = { reads: new Map(parent?.reads), wrote: false };
    return this.scopes.run(scope, async () => {
      try {
        const result = await read();
        this.recheck();
        return result;
      } catch (error) {
        this.recheck();
        throw error;
      } finally {
        if (parent) {
          for (const [id, epoch] of scope.reads) parent.reads.set(id, Math.min(parent.reads.get(id) ?? epoch, epoch));
          parent.wrote ||= scope.wrote;
        }
      }
    });
  }

  record<T>(from: ReadStamp, read: () => Promise<T>): Promise<{ value: T; read: ReadStamp }> {
    const scope: Scope = { reads: new Map(from), wrote: false };
    return this.scopes.run(scope, async () => ({ value: await read(), read: [...scope.reads] }));
  }

  api(original: ZulipApi, opts: { hideRefusals?: boolean } = {}): ZulipApi {
    const send = async (path: string, method: Method, params: Record<string, unknown> | undefined, ask: (pinned: Record<string, unknown> | undefined) => Promise<any>) => {
      this.recheck();
      if (method !== 'GET') {
        const answer = await ask(params);
        const scope = this.scopes.getStore();
        if (scope && !isRefusal(answer)) scope.wrote = true;
        return isRefusal(answer) && opts.hideRefusals ? withoutRefusalText(answer) : answer;
      }
      const epoch = this.clock;
      const answer = await ask(this.pin(path, params));
      if (isRefusal(answer)) {
        this.recheck();
        return opts.hideRefusals ? withoutRefusalText(answer) : answer;
      }
      const shown = this.project(path, params, answer, epoch);
      this.recheck();
      return shown;
    };
    return {
      request: (method: Method, path: string, what: string, params?: Record<string, unknown>, o?: RequestOptions) =>
        send(path, method, params, (pinned) => original.request(method, path, what, pinned, o)),
      requestAnswer: (method: Method, path: string, params?: Record<string, unknown>, o?: RequestOptions) =>
        send(path, method, params, (pinned) => original.requestAnswer(method, path, pinned, o)),
    };
  }

  private pin(path: string, params: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
    if (STREAMLESS_READS.has(path)) return params;
    const id = (TOPICS.exec(path) ?? STREAM.exec(path))?.[1];
    if (id !== undefined) {
      this.assert(Number(id));
      return params;
    }
    if (MESSAGE.test(path)) return params;
    if (path === '/get_stream_id') {
      this.named(String(params?.stream));
      return params;
    }
    if (path === '/streams') {
      this.requireKnown();
      return { ...params, include_public: false, include_subscribed: true };
    }
    if (path !== '/messages') throw new StreamPolicyError('unclassified read');
    const narrow = (Array.isArray(params?.narrow) ? params.narrow : []).map((term: any) => {
      const [operator, operand] = Array.isArray(term) ? term : [term.operator, term.operand];
      if (operator !== 'stream' && operator !== 'channel') return term;
      const streamId = typeof operand === 'number' ? operand : this.named(String(operand));
      this.assert(streamId);
      return { operator, operand: streamId };
    });
    return { ...params, narrow };
  }

  private project(path: string, params: Record<string, unknown> | undefined, answer: any, epoch: number): any {
    if (STREAMLESS_READS.has(path)) return answer;
    const history = (m: any) => {
      if (!Array.isArray(m?.edit_history) || m.edit_history.every((e: any) => e?.prev_stream === undefined || this.fresh(e.prev_stream, epoch))) return m;
      const { edit_history: _hidden, ...shown } = m;
      return shown;
    };
    const id = (TOPICS.exec(path) ?? STREAM.exec(path))?.[1];
    if (id !== undefined) this.assert(Number(id), epoch);
    else if (MESSAGE.test(path)) {
      if (answer.message !== undefined && answer.message?.type !== 'private') this.assert(answer.message?.stream_id, epoch);
      return { ...answer, message: history(answer.message) };
    } else if (path === '/get_stream_id') {
      this.assert(answer.stream_id, epoch);
      if (this.idOf(String(params?.stream)) !== answer.stream_id) throw new StreamPolicyError('revoked snapshot');
    } else if (path === '/streams') {
      const streams = (Array.isArray(answer.streams) ? answer.streams : []).filter((s: any) => this.fresh(s?.stream_id, epoch));
      for (const s of streams) this.assert(s.stream_id, epoch);
      return { ...answer, streams };
    } else {
      const messages = (Array.isArray(answer.messages) ? answer.messages : []).filter((m: any) => m?.type === 'private' || this.fresh(m?.stream_id, epoch));
      for (const m of messages) if (m.type !== 'private') this.assert(m.stream_id, epoch);
      return { ...answer, messages: messages.map(history) };
    }
    return answer;
  }
}
