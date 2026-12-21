# Lock attribution WebSocket handoff, version 1

Proposed shared protocol, not a Home Assistant Core standard. Matter Hub uses its
existing authenticated HA WebSocket. No separate server connection, discovery
address, token, dedicated user, webhook, service action, or per-lock configuration.
The receiver must implement these commands before this feature can deliver data.

## Capability discovery

Request (ordinary HA WebSocket request envelope includes its numeric `id`):

```json
{"id":1,"type":"lock_attribution/capabilities","version":1}
```

Successful HA result payload:

```json
{"version":1,"entities":["lock.front_door"]}
```

Advertise only loaded lock entities owned by a participating receiver and which
the authenticated connection may control. Multiple receivers must share ONE
command registration and entity-to-handler registry in HA; never overwrite each
other's WebSocket handlers. No integration-domain detection in Matter Hub.

Discovery is lazy on a sourced lock operation, shared across locks, cached for
60 seconds, and invalidated when HA reconnects. This is not a periodic poll.
Unknown commands, unavailable capabilities, or incompatible versions disable
delivery for that cache window, without affecting normal lock control.

## Attribution delivery

After the existing `lock.lock`, `lock.unlock`, or `lock.open` service call succeeds,
Matter Hub uses the context ID returned by HA in this request:

```json
{"id":2,"type":"lock_attribution/report","version":1,"entity_id":"lock.front_door","action":"lock.unlock","context_id":"EXACT_HA_SERVICE_CONTEXT_ID","source":"Google"}
```

Result payload: `{"accepted":true}` only when attached to that exact acknowledged
operation; otherwise `{"accepted":false}`. `source` is trimmed text, 1-128
characters, with no control characters. Accept arbitrary controller labels.
Matter Hub supplies the controller source resolved by its existing Matter path.
The receiver must treat this as authenticated caller-supplied attribution, not
cryptographic proof of a Google identity.

The report is metadata, NOT another lock command. Never operate the lock in the
report handler. Do not require admin: enforce ordinary control permission for the
entity, then match BOTH the operation context ID and authenticated caller user ID
against the actual service operation. Also match entity and action. Never attach
by nearest timestamp, latest record, shared Supervisor identity alone, or PIN alone.
Reject conflicting replay; identical replay may return accepted without a new event.

The service operation can finish before this report arrives. Retain a bounded,
short-lived context-to-acknowledged-operation map (recommended 120 seconds, at most
256 records). A successful HA service response alone is not hardware confirmation;
the receiver owns that confirmation. If the exact operation exists but its hardware
acknowledgement is still pending,
return `{"accepted":false,"pending":true}`. Only use `pending` after validating the
caller, entity, action and exact context against that in-flight operation. Unknown,
failed, expired, ambiguous or conflicting operations return `{"accepted":false}`
without `pending`; never treat a missing operation as pending.

Matter Hub retries only an explicitly pending metadata report every 500 ms, for at
most 30 seconds after capability discovery. Each attempt retains the identical
context, entity, action and source. Stop on acceptance, terminal rejection,
transport error, timeout, disconnect or session replacement. Legacy receivers that
return only `accepted:false` retain their existing terminal-rejection behavior.
Identical accepted replays must not emit another activity event. Missing evidence
remains unknown; this bounded wait does not guarantee delivery after an outage.

The original service call retains its existing `code` field. No PIN, PIN hash,
Matter Hub stored username, or credential data is included in the report. Resolve
the person from the receiver's existing named credentials while processing that
original command; retain no full PIN in attribution metadata. Preserve existing
Companion App/keypad attribution. A source label must never replace the person.

Delivery is best effort with a 5-second maximum timeout per request, additionally
bounded by the remaining 30-second confirmation window. A refusal, disconnect,
missing context, or timeout must not repeat the physical command, change its
success result, or apply attribution to a subsequent operation. No delivery is
attempted after a failed service call or for commands rejected by the Matter PIN gate.

## Current limits

The Matter Hub side is implemented locally. Receiver support and live end-to-end
verification are still required. Version 1 forwards source only; it does not
forward Matter Hub's credential names.

## Safety and setup review

No manual connection configuration is required by either side of this contract.
Receivers register their entities automatically during integration setup and
remove them on unload; capability discovery follows on the first sourced command.
A newly loaded receiver may remain undiscovered for up to the 60-second cache
window. No network scanning or unauthenticated local API access is involved.

Receiver validation is mandatory, not implemented by the sender: exact operation
context, caller, entity, action and hardware acknowledgement must all match.
Unmatched, pending, expired, failed, ambiguous or conflicting operations must
remain unattributed. Source reports cannot establish the person's identity.
The sender abandons delivery if HA reconnects before the report is dispatched.
End-to-end absence of misattribution cannot be verified until the receiver exists
and its permission checks, concurrent operations and replay cases are tested.
