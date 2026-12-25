- `ZULIP_STREAMS_MODE=subscribed` confines the agent to the streams the bot is
  subscribed to: tools, resources, notifications and injected context refuse or
  leave out all others, also while a subscription changes. `public` ignores the
  stream allowlist and keeps mutes. Unset or `list`, nothing changes.
