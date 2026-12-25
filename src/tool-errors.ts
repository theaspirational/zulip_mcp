import { agentSafeError, factsForAgent, isTransportError } from './agent-errors.js';
import { MessageLinkRefused } from './message-links.js';
import { SendRefused } from './outgoing.js';
import { AgentTextError, StreamPolicyError } from './refusals.js';
import { refusalFacts, refusalLabel, WRITE_MAY_HAVE_BEEN_APPLIED, ZulipNoAnswer, ZulipRefused } from './zulip-api.js';

export const OPERATION_REFUSED = 'Operation refused by subscribed-stream policy';
export const READ_REFUSED = 'Read refused by subscribed-stream policy';

const MAX_WRAPPED = 64;

function wrappedErrors(error: unknown): unknown[] {
  const seen = new Set<unknown>();
  const pending = [error];
  while (pending.length > 0 && seen.size < MAX_WRAPPED) {
    const value = pending.shift();
    if (typeof value !== 'object' || value === null || seen.has(value)) continue;
    seen.add(value);
    for (const key of ['cause', 'error', 'originalError', 'innerError']) pending.push((value as Record<string, unknown>)[key]);
  }
  return [...seen];
}

function ownText(error: unknown): string | undefined {
  const shown = error instanceof AgentTextError || error instanceof ZulipNoAnswer || error instanceof MessageLinkRefused || isTransportError(error);
  return shown ? agentSafeError(error).message : undefined;
}

function labelled(error: unknown): string | undefined {
  if (error instanceof SendRefused) return refusalLabel(error.answer.code, refusalFacts(error.answer).status);
  if (!(error instanceof ZulipRefused)) return undefined;
  return refusalLabel(error.code, error.status) +
    (error.mayHaveBeenApplied ? `. ${WRITE_MAY_HAVE_BEEN_APPLIED}` : '') +
    (error.retryAfterSeconds !== undefined ? `. Retry after ${error.retryAfterSeconds} seconds.` : '');
}

export function subscribedError(error: unknown, policyText = OPERATION_REFUSED): string {
  const errors = wrappedErrors(error);
  const { before, after } = factsForAgent(errors);
  const policy = errors.filter((e) => e instanceof StreamPolicyError);
  if (policy.length > 0) {
    const wrote = policy.some((e) => e.afterWrite) ? '. Zulip had accepted a write of this call before that: check before repeating it.' : '';
    const unknown = policy.some((e) => e.reason === 'unknown state') ? ": the bot's subscriptions are not known right now; try again in a moment" : '';
    return before || after ? `Error: ${before}${policyText}${unknown}${wrote}${after}` : `${policyText}${unknown}${wrote}`;
  }
  const outermost = ownText(errors[0]);
  if (outermost !== undefined) return `Error: ${outermost}`;
  for (const nested of errors) {
    const text = ownText(nested) ?? labelled(nested);
    if (text !== undefined) return `Error: ${before}${text}${after}`;
    if (nested instanceof Error && ['TimeoutError', 'AbortError'].includes(nested.name)) return `Error: ${before}timeout error${after}`;
  }
  return `Error: ${before}internal error${after}`;
}
