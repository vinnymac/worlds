---
'@fantasticfour/world-nats-jetstream': patch
---

Delete the consumer behind every KV key listing and watch. `kv.keys()` and
`kv.watch()` from `@nats-io/kv` leave their ordered consumer on the stream for
5 minutes, and NATS 2.15 caps a stream at 1000 consumers by default, so a busy
world failed with `maximum consumers limit reached`. Tested against NATS 2.15.
