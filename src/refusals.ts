export class AgentTextError extends Error {}

export type PolicyReason = 'revoked snapshot' | 'unknown state' | 'attachment not in message' | 'unclassified read';

export class StreamPolicyError extends Error {
  constructor(readonly reason?: PolicyReason, readonly afterWrite = false) {
    super(`Read refused by subscribed-stream policy${reason ? `: ${reason}` : ''}`);
    this.name = 'StreamPolicyError';
  }
}
