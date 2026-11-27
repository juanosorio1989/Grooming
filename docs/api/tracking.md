# Tracking

## Live updates

Visit changes are pushed to clients over Server-Sent Events (SSE). The stream
endpoints (board and tracking) are added in later tasks; the plumbing lives in
`apps/api/src/realtime/`.

- **Transport:** writes publish a `VisitEnvelope` as JSON on Redis channels
  `org:{orgId}:appt:{appointmentId}` and
  `org:{orgId}:board:{locationId}:{date}`. One shared subscriber connection
  serves all streams; a channel is subscribed on the first listener and
  unsubscribed when the last one leaves. A failed publish is logged and never
  fails the committed write.
- **Event shape:** the SSE `event` name is the event `type` (`visit`,
  `segment`, `kennel_conflict`) and `data` is the `VisitEvent` JSON
  (`type`, `appointmentId`, `visitId`, `step`, `stepStatus`, `status`, `eta`,
  `at`). Routing fields (`orgId`, `locationId`, `date`, `staffIds`) are never
  sent to clients.
- **Subscribe failure:** if Redis cannot SUBSCRIBE, the stream errors (the SSE
  connection closes) instead of staying open with only pings; the client
  reconnects or falls back to polling, and a later request subscribes afresh.
- **Schema strip:** each event is re-parsed with `VisitEventSchema`, so unknown
  keys are stripped and an event failing the parse is logged and dropped.
- **Heartbeat:** every 25 s the server sends `event: ping` with `data: {}` so
  proxies keep the connection open.
- **Polling fallback:** clients that cannot hold an SSE connection (or lose it)
  poll the regular read endpoint every 30 s.
