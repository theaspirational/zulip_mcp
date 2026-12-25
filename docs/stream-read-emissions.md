# Stream modes and read boundaries

What keeps `ZULIP_STREAMS_MODE=subscribed` closed. `README.md` describes the
modes for operators.

## Who decides

`Subscriptions` holds the ids of the streams the bot is subscribed to, or
nothing when they are not known. It is filled from the answer to the event
queue registration (or `GET /users/me/subscriptions` when that carries no
list), kept by `subscription` events, and emptied before each registration and
when a poll for events fails, until it has been read again.
Public visibility of a stream never counts as a subscription.

`StreamReadGate` joins that with the stream directory and the filters file. A
stream is readable while it is subscribed, named by the directory, on the
allowlist and not muted. For each stream the gate remembers since when that has
held, by its own clock. A read keeps the clock's value from its start, and is
good only if the stream has been readable ever since. So a stream taken away
and given back invalidates what was read before, and other streams' changes
don't.

Subscriptions that are unknown refuse reads as well, but they purge nothing and
invalidate nothing: a message refused only for that reason is held and read
again from history.

## Where stream content could get out

| Surface | Guard |
| --- | --- |
| Tool calls and resources | The gated API pins stream names to ids, filters lists and message pages, and refuses any path it doesn't know. The whole call is checked again before its answer leaves |
| Reply targets, message links, polls, moves | The same API; a move also needs its destination readable, before the `PATCH` |
| Attachments | `message_id` of a readable message that contains the path |
| Monitoring | State pinned to the stream id; views leave out what isn't readable |
| Channel lists and announcements | Descriptors of streams the bot doesn't have are left out, and withdrawn channels are removed at the host |
| Messages, reactions, edits, votes, missed blocks | Each carries the reads it came from, except the lookup of a quoted message, which only tells whether the bot wrote it; checked when it enters the channel's lane and again when it is sent |
| Moves out of reach | Reported as a deletion. The message is forgotten at once, and later events from the other stream are ignored |
| `edit_history` in raw messages | Left out when it names a stream that isn't readable |
| Injected context, history on open | Checked as a whole after the last read |
| `channels/publish` | The stream must be readable, and must not have been taken away since its topic was learnt. A mute in between doesn't matter |
| System notices | Generic text without message ids; one that names channels is checked like a message from them |
| Errors | Zulip's code and HTTP status, not its text |

Read stamps stay inside the process: no notification, state file or log line
carries them.

A withdrawal closes the gate at once. The adapter's cache and monitoring are
cleared with it; the channel's watermark, tallies, held ids, batch and reply
topic are cleared by a job on the channel's lane, behind the job that is
running. What waited in the lane fails its check when its turn comes.

This confines reading, not writing: a send to a stream by name uses the bot's
own rights. `listen` can subscribe the bot to any stream Zulip lets it join.
