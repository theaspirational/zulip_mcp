export type StreamsMode = 'list' | 'subscribed' | 'public';

export function parseStreamsMode(mode: string | undefined): StreamsMode {
  if (mode === undefined) return 'list';
  if (mode === 'list' || mode === 'subscribed' || mode === 'public') return mode;
  throw new Error('ZULIP_STREAMS_MODE must be list, subscribed, or public');
}

export interface ZulipSubscriptionEvent {
  op?: unknown;
  subscriptions?: unknown;
  stream_ids?: unknown;
  stream_id?: unknown;
  user_ids?: unknown;
  user_id?: unknown;
}

function streamIds(list: unknown): number[] {
  if (!Array.isArray(list)) return [];
  return list
    .map((s) => (typeof s === 'object' && s !== null ? (s as { stream_id?: unknown }).stream_id : s))
    .filter((id): id is number => Number.isSafeInteger(id) && (id as number) > 0);
}

export class Subscriptions {
  readonly mode: StreamsMode;
  readonly configured: boolean;
  private held: Set<number> | null = null;
  private revision = 0;
  private listeners: (() => void)[] = [];
  private waiters: (() => void)[] = [];

  constructor(mode: string | undefined) {
    this.mode = parseStreamsMode(mode);
    this.configured = mode !== undefined;
  }

  get known(): boolean {
    return this.mode !== 'subscribed' || this.held !== null;
  }

  has(streamId: number): boolean {
    return this.mode !== 'subscribed' || this.held?.has(streamId) === true;
  }

  ids(): number[] {
    return [...(this.held ?? [])];
  }

  onChange(listener: () => void): void {
    this.listeners.push(listener);
  }

  whenKnown(timeoutMs?: number): Promise<void> {
    if (this.known) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = timeoutMs === undefined ? undefined : setTimeout(done, timeoutMs);
      const waiters = this.waiters;
      function done(): void {
        clearTimeout(timer);
        const at = waiters.indexOf(done);
        if (at >= 0) waiters.splice(at, 1);
        resolve();
      }
      waiters.push(done);
    });
  }

  invalidate(): void {
    if (this.mode !== 'subscribed') return;
    this.held = null;
    this.changed();
  }

  adopt(list: unknown): boolean {
    if (this.mode !== 'subscribed') return true;
    const ids = streamIds(list);
    if (!Array.isArray(list) || ids.length !== list.length) return false;
    this.held = new Set(ids);
    this.changed();
    for (const done of [...this.waiters]) done();
    return true;
  }

  async load(read: () => Promise<unknown>, attempts = 3): Promise<boolean> {
    for (let i = 0; i < attempts; i++) {
      const revision = this.revision;
      const list = await read();
      if (revision === this.revision) return this.adopt(list);
    }
    return false;
  }

  drop(ids: number[]): void {
    if (!ids.some((id) => this.held?.has(id))) return;
    for (const id of ids) this.held!.delete(id);
    this.changed();
  }

  apply(event: ZulipSubscriptionEvent, selfUserId: number | null): void {
    if (this.mode !== 'subscribed') return;
    const op = String(event.op);
    if (op.startsWith('peer_')) {
      const users = Array.isArray(event.user_ids) ? event.user_ids : [event.user_id];
      if (selfUserId === null || !users.includes(selfUserId)) return;
    }
    const ids = Array.isArray(event.subscriptions) ? streamIds(event.subscriptions)
      : Array.isArray(event.stream_ids) ? streamIds(event.stream_ids) : streamIds([event.stream_id]);
    if (op === 'add' || op === 'peer_add') {
      for (const id of ids) this.held?.add(id);
    } else if (op === 'remove' || op === 'peer_remove') {
      for (const id of ids) this.held?.delete(id);
    } else return;
    this.changed();
  }

  private changed(): void {
    this.revision++;
    for (const listener of this.listeners) listener();
  }
}
