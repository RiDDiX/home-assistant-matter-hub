# Lock attribution WebSocket handoff, version 1

Proposed shared protocol, not a Home Assistant Core standard. Matter Hub uses its
existing authenticated HA WebSocket. No separate server connection, discovery
address, token, dedicated user, webhook, service action, or per-lock configuration.

A receiver may own a lock directly or be a separate connector observing supported
integrations' public operation events. Matter Hub treats both identically.

## Attribution delivery

After a successful `lock.lock`, `lock.unlock` or `lock.open` call, Matter Hub
sends the controller source with the exact context ID returned by HA:

```json
{"id":2,"type":"lock_attribution/report","version":1,"entity_id":"lock.front_door","action":"lock.unlock","context_id":"EXACT_HA_SERVICE_CONTEXT_ID","source":"Google"}
```

Result payload: `{"accepted":true}` when the receiver has independently observed
that exact command and accepted the source for it. The receiver may accept the
report before hardware confirmation, then attach the source when matching device
evidence arrives. Unknown, failed, expired, ambiguous or conflicting operations
return `{"accepted":false}`.

`source` is trimmed text, 1-128 characters, with no control characters. Accept
arbitrary controller labels. The receiver must treat this as authenticated
caller-supplied attribution, not cryptographic proof of a Google identity.

The report is metadata, not another lock command. Never operate the lock in the
report handler. Do not require admin: enforce ordinary control permission for the
entity, then match the operation context ID and authenticated caller user ID
against the actual service operation. Also match entity and action. Never attach
by nearest timestamp, latest record, shared Supervisor identity alone, or PIN
alone. Reject conflicting replay; identical replay may return accepted without a
new event.

The original service call retains its existing `code` field. No PIN, PIN hash,
Matter Hub stored username, or credential data is included in the report.

Unsupported receivers retain normal lock control. An unknown command is ignored.

## Safety

Failed service calls and rejected Matter PINs do not send attribution. The
physical lock service is never repeated by attribution delivery. Subsequent
commands cannot inherit an earlier report's context or source. Normal debounce
keys are retained, with the final buffered command's complete payload selected
atomically.

Source reports cannot establish the person's identity. Credential names remain
the lock integration's responsibility.
