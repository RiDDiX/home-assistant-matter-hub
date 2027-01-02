# Lock

Home Assistant `lock` entities are mapped to Matter **DoorLock** devices with PIN code support where available.

## Features

- **Lock**, Always allowed, no PIN required
- **Unlock**, Requires PIN if credentials are configured
- **Unlock with timeout**, Unlocks through Home Assistant like Unlock and locks again when the timeout runs out. The timer lives only in memory: if HAMH restarts before it runs out, the lock stays unlocked. Since v2.2.0 the timer is dropped if the lock reports locked again more than 30 seconds after the timed unlock, so it no longer locks after a later unlock
- **Unlatch / Unbolt**, Available when the HA entity supports the `OPEN` feature. Unlatch (unlock) maps to `lock.open`, unbolt maps to `lock.unlock`. Apple Home has no Unlatch button, its Unlock opens the latch.

## State Mapping

| HA State | Matter Lock State |
|----------|------------------|
| `locked` | Locked |
| `unlocked` / `unlocking` | Unlocked |
| `open` / `opening` | Unlatched |
| `locking` | Previous state since v2.2.0, Locked in earlier versions |
| Anything else, like `jammed` or `unavailable` | Not fully locked |

Since v2.2.0 the controller keeps showing the previous state while Home Assistant reports `locking`, until the lock confirms that it is locked. A jam during locking is not shown as locked. If HAMH starts while the lock is locking, it reads as unlocked. Earlier versions, including Stable up to v2.1.2, show `locking` as Locked right away.

### Door Position Sensor

New in v2.2.0. Earlier versions, including Stable up to v2.1.2, do not have it.

In the lock's entity mapping, select a **Door contact sensor** (`doorPositionEntity`). The bridge adds Matter's Door Position Sensor feature to that lock endpoint. The sensor's `on` and `off` states report an open or closed door through `DoorState`. A missing or unavailable reading reports an unknown position.

The lock's state still comes from the lock entity. The sensor can also keep its own Matter endpoint.

Apple Home can show the door-left-open notification and an automatic locking delay when a contact is mapped. The bridge exposes the delay through Matter's `AutoRelockTime` attribute, which defaults to off.

When a controller sets a delay, the countdown starts once the door is closed and the lock is unlocked, provided the door was open since the lock was last locked. It does not matter whether the contact or the lock reports first. If the door opens and closes while the lock still reads locked, the lock has to report unlocked within 30 seconds of the opening. Unlocking without opening the door does not start the countdown, so the lock then stays unlocked.

The countdown stops when the door opens again, the contact reading becomes unknown or the lock is no longer unlocked. It starts from the beginning when the conditions are met again. Changing the delay or unlocking again from a controller restarts it. **Unlock with timeout** keeps its own timer and locks when the time is up, even with the door open. Since v2.2.0 that timer stops if the lock reports locked again more than 30 seconds after the timed unlock. A door countdown checks the contact and the lock again right before it sends the lock command. If Home Assistant cannot take the lock command when the countdown ends, or fails to run a lock command from a controller, the countdown is not retried until the door or the lock changes again. A countdown in progress is lost on a restart and when the endpoint is rebuilt, for example after a mapping change, and the lock then stays unlocked.

After you add or remove the sensor, a controller may need the lock removed and added again. Door-position features in controller apps depend on the controller and its software version. So far they are tested with Apple Home only.

### Lock events

Since v2.2.0 every change between locked, unlocked and unlatched also goes out as a Matter lock operation event. A command from a controller names that controller as the source, the relock after an unlock with timeout or after the door closed is reported as automatic, and any other change (Home Assistant, keypad, thumb turn) has no source, because Home Assistant does not say who moved the lock. No event is sent at startup or when the latch falls back from unlatched to unlocked. If the lock was `unavailable` or `unknown` in between and comes back in another state, v2.3.0-alpha.1057 and later send the event, earlier versions do not. Since v2.2.0 an event also follows a jam if the lock ends up in another state than before it, and a lock that was already locking when HAMH started sends one when it is done. Whether a controller shows a notification for it is up to the controller.

Since v2.3.0-alpha.1057 controllers also get an error event when a remote unlock is refused over a missing or wrong PIN or when Home Assistant fails to run a lock command, an alarm when the lock reports `jammed`, and an event for each user or PIN a controller adds, changes or removes. An unlock with a PIN names the user it belongs to. No event contains the PIN. When one unlock command also pulls the latch, both events name the controller. HAMH logs every lock event it sends, and the diagnostic export contains these lines.

## PIN Credentials

You can set one PIN code per lock on the **Lock Credentials** page to require a code when unlocking from a Matter controller.

### Setup

1. Open the **Lock Credentials** page
2. Click **Add Lock Credential**
3. Pick your lock entity
4. Enter the PIN code and, if you like, a name. The PIN must be digits only, 4 to 8 by default. **Min PIN length** and **Max PIN length** in the entity mapping change that
5. Save

When PIN credentials are configured, controllers will prompt for a code before unlocking. The PIN is validated by the bridge, only matching codes will trigger the unlock action in HA (`lock.unlock`, or `lock.open` when the entity supports `OPEN`).

### Lock without PIN

Locking is always allowed without a PIN. Only the unlock action requires PIN entry when credentials are configured.

Only enabled PINs count. Disabling the last enabled PIN, on the Lock Credentials page or, since v2.2.0, from a controller, also turns off the PIN check for remote unlock.

### Renaming a lock

Since v2.3.0-alpha.1069 the PINs follow a lock when you rename its entity in Home Assistant. HAMH recognizes the lock by the unique ID that its integration gave it. This also works when you restore app-wide data into another Home Assistant, if the backup comes from this version or a later one.

The entry of the old entity ID stays on the **Lock Credentials** page, so a new lock that takes over this entity ID still asks for the PIN. To get rid of the PIN for good, delete this entry too.

Earlier versions keep the PINs only under the old entity ID, and the renamed lock then unlocks remotely **without a PIN**. If you renamed a lock before the update, open the **Lock Credentials** page and set the PIN again for the new entity ID. A lock without a unique ID needs this on every version.

If you remove a lock from Home Assistant and add it again, it can get a new unique ID and a new entity ID. Check its PIN on the **Lock Credentials** page afterward.

### Apple Home access code prompt

After commissioning a lock with PIN support, Apple Home may show a one-time "Set Up an Access Code" prompt the first time you open the lock's details. Enter the same PIN you configured for this entity in HAMH so Apple Home and the bridge agree on the credential.

`disableLockPin` only turns off the PIN check for remote unlock. The lock still offers PIN codes, so Apple Home still asks for an access code.

### Lock without a keypad

For a lock without a keypad, turn on **Lock has no keypad** in the entity mapping (`lockWithoutPin`). HAMH then exposes the lock without the User and PIN features, so controllers offer no access code setup. Lock, unlock and unlatch keep working. Controllers can keep the old features cached; if the prompt stays, remove the lock in the controller app and pair again. Locks without this setting are unchanged. Available since v2.0.59 (v2.1.0-alpha.925).

### Several PINs

New in v2.2.0. Earlier versions, including Stable up to v2.1.2, keep one PIN per lock.

Controllers that support it can set up to ten users on a lock whose PINs are kept by HAMH, each user with one PIN. A PIN that already exists stays user 1. Any of the enabled PINs unlocks the lock.

The **Lock Credentials** page lists the PINs set by controllers and can disable or delete each one. Each PIN can get a display name there (since v2.2.0). The name stays in HAMH; a controller only sees it, cut to the Matter limit of 10 bytes, for a PIN that has no name set by a controller. Adding or changing a PIN on that page applies to user 1.

Any paired controller can remove any user or PIN. Matter does not tie removal to the controller that created it. A user that a controller disables keeps its PIN, but that PIN no longer unlocks. Since v2.2.0 a new PIN for a disabled user starts disabled too. A user without a PIN that was disabled by an earlier version still gets an enabled PIN. Clearing the last PIN of a user removes the user, as the Matter spec requires. When no enabled PIN is left, remote unlock needs no PIN, as before.

A lock that programs a physical keypad slot (`lockUsercodeService`) still has one PIN. PINs of other users from before the keypad was set up stay stored. Since v2.3.0-alpha.1057 they still count for remote unlock while they are enabled: the lock asks for a PIN and takes them. Earlier versions ignored them, so without a PIN for user 1 the lock could be unlocked without one. Delete PINs you no longer need on the **Lock Credentials** page. Older HAMH versions know one PIN per lock. After a downgrade an older version keeps the PIN of user 1. If there is no user 1, it keeps one of the other PINs.

### Programming the physical lock (opt-in)

By default the PIN lives only in HAMH. It gates remote unlock at the bridge and is never written to the lock hardware.

If you want a code that a controller sets or clears to also land on the physical lock, set both `lockUsercodeService` and `lockUsercodeSlot` on the entity mapping. When they are set, a controller's `SetCredential` also programs that slot on the lock, and `ClearCredential` clears it.

| Service | PIN parameter | Slot parameter |
|---------|---------------|----------------|
| `zwave_js.set_lock_usercode` | `usercode` | `code_slot` |
| `zha.set_lock_user_code` | `user_code` | `code_slot` |

The clear call is derived from the set service (`zwave_js.clear_lock_usercode`, `zha.clear_lock_user_code`). The slot number is passed verbatim; it defaults to `1` when only the service is set. The service targets the lock entity, so no separate target is needed.

The physical program runs before the stored credential changes: a code the lock rejects fails the controller's command instead of being stored, and a clear the lock refuses keeps the credential instead of reporting it gone. Since v2.3.0-alpha.1057 this also covers a keypad that only another bridge maps for the same lock. This is independent of `disableLockPin`. Removing a user clears the physical slot also when the PIN was disabled in the web UI, and "clear all PIN credentials" (credential index 0xFFFE) clears all PINs. Since v2.2.0 the physical slot is only cleared when HAMH holds a PIN for user 1, so a code set on the lock some other way stays. Earlier versions, including Stable up to v2.1.2, also clear the slot without a stored PIN when a controller clears a credential.

A code on the keypad cannot be disabled, and HAMH keeps only a hash of the PIN, so it could not program the code again later. Since v2.2.0 a controller that tries to disable that user, or to give a disabled user a PIN, gets an error. Earlier versions, including Stable up to v2.1.2, give no error and the code keeps working on the keypad.

Since v2.2.0 the Lock Credentials page follows the same rules for user 1. Earlier versions, including Stable up to v2.1.2, change only the PIN in HAMH there and leave the keypad as it is. Saving a PIN programs the slot first and deleting the PIN clears the slot first. Switching the PIN off is refused, switching it on works: a PIN switched off by an earlier version was never removed from the keypad. To give a switched off user a new PIN, switch it on first. When several bridges map the lock with different slots, each slot is programmed and cleared. If a Home Assistant call fails, the stored PIN stays as it was and the page shows the error. A failed save takes its new code back off the slots it already programmed. Those slots no longer hold the old PIN either, so set the PIN again. A call that timed out may still have run in Home Assistant, so check the lock after a timeout.

## Unlatch (Unbolting)

Since v2.0.25, the Unbolting feature is automatically enabled when your HA lock entity supports the `OPEN` feature (reported in `supported_features`).

When enabled:
- Unlatch (unlock) calls `lock.open`; unbolt (Google's "open door when unlocking" off) calls `lock.unlock`
- Apple Home has no Unlatch button, only Lock and Unlock ([#514](https://github.com/RiDDiX/home-assistant-matter-hub/issues/514)). Apple only knows the plain unlock command, and on a lock with Unbolting that command pulls the latch, so Unlock in Apple Home calls `lock.open`
- Useful for door openers, electric strikes, and motorized locks with separate unlatch capability

## Compatibility

| Controller | Lock | Unlock | PIN Entry | Unlatch |
|------------|------|--------|-----------|---------|
| Apple Home | ✅ | ✅ | ✅ | ⚠️ |
| Google Home | ✅ | ⚠️ | ⚠️ | ✅ |
| Amazon Alexa | ✅ | ✅ | ⚠️ | ❌ |

> **Apple Home** shows no Unlatch button. On a lock with `OPEN`, Unlock is the unlatch.
>
> **Google Home** has disabled voice unlock for Matter locks (Google policy). You can still unlock via the Google Home app. Its "Open door when unlocking" setting picks unlatch or unbolt ([#397](https://github.com/RiDDiX/home-assistant-matter-hub/issues/397)).
>
> **PIN entry** support varies by controller. Apple Home has the best PIN code support.

## Troubleshooting

### Controller won't unlock the door

1. Check if you have PIN credentials configured, if so, ensure the controller supports PIN entry
2. Try unlocking via the controller app (not voice) to see if a PIN prompt appears
3. Google Home blocks voice unlock for Matter locks by policy

### No Unlatch button in Apple Home

Apple Home has no Unlatch button for Matter locks, whatever the bridge advertises ([#514](https://github.com/RiDDiX/home-assistant-matter-hub/issues/514)). On a lock with `OPEN`, Unlock in Apple Home already pulls the latch (`lock.open`). If the door does not open:

1. Verify your HA lock entity supports the `OPEN` feature (check `supported_features` in Developer Tools → States)
2. Remove and re-add the device in Apple Home (device capabilities changed)
3. Ensure you're on v2.0.25 or later

### Lock state not updating

Check that your HA lock entity is updating its state correctly in Developer Tools. Some lock integrations have a delay between the physical lock state and the HA state update. The bridge reflects whatever state HA reports.
