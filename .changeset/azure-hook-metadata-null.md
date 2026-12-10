---
'@fantasticfour/world-azure': patch
---

Return `undefined`, not `null`, for a hook created without metadata. Cosmos
stores an absent metadata as CBOR null, and reading it back as null made
`getHookByToken` throw `Invalid input` in core's devalue hydration, so every
hook resume failed. Found by the real-runtime e2e suite.
