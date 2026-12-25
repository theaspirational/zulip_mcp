- `ZULIP_POLLS=1` adds `send_poll`, `get_poll_results` and `vote_poll`, and
  delivers poll votes, except the bot's own, as `zulip:poll-vote`
  notifications. Without it the tool
  list, the manifest and the event queue registration are unchanged.
