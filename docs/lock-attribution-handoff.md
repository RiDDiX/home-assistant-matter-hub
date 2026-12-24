# Lock attribution WebSocket handoff, version 1

Proposed shared protocol, not a Home Assistant Core standard. Matter Hub uses its
existing authenticated HA WebSocket. No separate server connection, discovery
address, token, dedicated user, webhook, service action, or per-lock configuration.
A receiver integration must implement these commands before this feature can
deliver data. It may own a lock directly or act as a connector for locks exposed
by other integrations. The sender does not distinguish those arrangements.

## Capability discovery

Request (ordinary HA WebSocket request envelope includes its numeric `id`):

```json
{"id":1,"type":"lock_attribution/capabilities","version":1}
```

Successful HA result payload:

```json
{"version":1,"entities":["lock.front_door"]}
```

Advertise only loaded lock entities which the authenticated connection may control
and for which the receiver can establish an exact operation association. The
receiver need not own those entities: a connector may observe supported lock
integrations through their public operation events. It must finish setting up
its observation before advertising a lock, and withdraw support when the lock or
its event provider unloads. Do not advertise locks merely because they exist.

One HA-side host registers these two commands and dispatches to its supported
entities/adapters. Multiple lock adapters must not overwrite each other's handlers.
Matter Hub sends to this host over its existing HA connection; it neither connects
to individual integrations nor inspects their domains, names, or private objects.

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
the receiver must observe the device's acknowledgement or operation event. If it
has independently observed the exact service call but is still waiting for its
matching device evidence, return `{"accepted":false,"pending":true}`. Only use `pending` after validating the
caller, entity, action and exact context against that observed operation. Seeing a
report alone is not evidence that a command exists. Unknown, failed, expired,
ambiguous or conflicting operations return `{"accepted":false}`
without `pending`; never treat a missing operation as pending.

Matter Hub retries only an explicitly pending metadata report every 500 ms, for at
most 30 seconds after capability discovery. Each attempt retains the identical
context, entity, action and source. Stop on acceptance, terminal rejection,
transport error, timeout, disconnect or session replacement. Legacy receivers that
return only `accepted:false` retain their existing terminal-rejection behavior.
Identical accepted replays must not emit another activity event. Missing evidence
remains unknown; this bounded wait does not guarantee delivery after an outage.

The original service call retains its existing `code` field. No PIN, PIN hash,
Matter Hub stored username, or credential data is included in the report. A
connector must not intercept, retain, hash, or log that code for attribution. It
combines the reported source with supported operation evidence; it does not need
to own or process the lock's credentials. A person/credential name, if supplied by
the lock integration, is separate from the original HA caller account and the
controller label. Do not invent missing identity or match HA accounts by names.
Preserve existing Companion App/keypad attribution. A source label must never
replace the person or rewrite an existing event's authorization context.

Delivery is best effort with a 5-second maximum timeout per request, additionally
bounded by the remaining 30-second confirmation window. A refusal, disconnect,
missing context, or timeout must not repeat the physical command, change its
success result, or apply attribution to a subsequent operation. No delivery is
attempted after a failed service call or for commands rejected by the Matter PIN gate.

## Connector operation evidence

The connector normalizes supported public events to the following evidence;
these fields are not added to Matter Hub's report payload:

- The destination lock entity and operation kind, obtained from an explicit,
  unambiguous event-to-lock association (for example HA's registries).
- The original HA service context ID and caller user ID, when supplied by the
  provider. The event notification's own context is not a substitute.
- The device acknowledgement/operation identity and its success or failure.

Bind the source only after that evidence matches the report's entity, action and
context, and the report connection's authenticated caller matches the original
caller. Require complete operation identity and reject ambiguity or reuse. A
failed operation must not be represented as a successful lock/unlock. A timestamp,
last-seen state, friendly name, or an optimistic lock state cannot establish the
association. Do not access another integration's runtime internals.

Evidence can arrive before or after the report. Retain only bounded, short-lived
operation metadata, deduplicate identical reports and records, and reject a source
change for an already accepted operation. Reset pending state on unload/restart;
restored historical event state is not a newly acknowledged operation. Provider
adapters, permission checks, evidence observation and any combined sensor belong
to the receiver integration, not to Matter Hub.

## Current limits

The sender supports the optional connector contract, but no production connector
is implemented by this PR. Tests with a connector double verify sender behavior;
they do not validate a real receiver's permissions or device-event matching.
Receiver implementation and live end-to-end verification remain required. Version
1 forwards source only; it does not forward Matter Hub's credential names.

## Safety and setup review

No manual connection configuration is required by either side of this contract.
Receivers discover supported lock/event relationships during integration setup and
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
