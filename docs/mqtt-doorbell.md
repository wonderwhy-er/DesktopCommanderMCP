# MQTT command delivery

`DEVICE_MQTT_V2_TRANSPORT_ENABLED` controls the MQTT receiver. It defaults to off.
Once subscribed, the device advertises `transport_mqtt_v1: true`.

`BACKEND_MQTT_V2_TRANSPORT_ENABLED` allows the backend to publish to enabled,
subscribed devices. The backend evaluates `MQTT_V2_ON_DEVICE_EXECUTION_ENABLED`
once per command and stores the decision in `metadata.execute_via_mqtt`. A
disconnected publisher or a missing device subscription selects Broadcast.
Neither backend flag starts or stops the receiver.

Keep MQTT disabled until both builds are deployed. Calls from older backends
without a stored route default to Broadcast. Release the receiver to 10% first.
Then enable publication at 100%, check delivery, and enable execution at 100%.
Expand by changing only the device percentage. For rollback, turn execution
off first and let outstanding calls finish before stopping either transport.

The PostgreSQL trigger sends `new_call` on the private Broadcast topic
`user:<user_id>` with `call_id`, `device_id` and `tool_name`. MQTT uses
`dc/mqtt/v1/users/<user_id>/devices/<device_id>/new_call` with `call_id`,
`device_id`, `user_id` and a required boolean `execute_via_mqtt`. The receiver
rejects additional MQTT fields.

| Stored decision | MQTT packet | Live execution |
|---|---|---|
| Missing or `null` | Any or none | Only Broadcast can claim the call. |
| `false` | None or `false` | Broadcast. MQTT only records receipt. |
| `true` | `true` | MQTT. Broadcast cannot claim even when it arrives first. |

Each live claim checks the route, call ID, device ID, pending status and
deadline in one database update. Only a returned row authorizes execution.
An unconfirmed write can cause a timeout. After a successful claim, the
device applies `metadata.rollouts`, so the first Broadcast call after device
rollback can stop the receiver even if its cached flags are stale.

`received_from_backend` records Broadcast as `observed`. MQTT records
`selected` for an execution attempt and `observed` for a receipt only.

When Broadcast joins or MQTT subscribes, the device checks the database for
its unexpired pending calls. Recovery requires an active session and a ready
local executor. It ignores cached flags and the original notification route.
The device emits `call_recovery_started` for each call it tries to recover.

A confirmed `call_claimed` identifies the winning route as `mqtt`, `broadcast` or
`recovery`. Join the events by `call_id`.
The device emits `tool_call_completed` with `success`, `tool_error`, `timeout` or
`exception` before writing the result.

The device emits no transport event for database writes. Older devices can
still report `publish_from_device` for Broadcast. A device completion alone
does not confirm that the result was saved.

Every valid MQTT receipt, including a retry, has a unique observation ID
and UTC timestamp.
Device telemetry omits MQTT notification/attempt IDs and monotonic timestamps.
Telemetry uses the existing sender, privacy controls and opt-outs. Cross-process clocks
cannot establish exact one-way latency.

The device saves completed and failed calls in `mcp_remote_calls` without sending
an MQTT result notification. The backend reads the stored result by polling
or after a Broadcast notification from the database.

Enrollment uses `/device/mqtt/enroll` over HTTPS, with a local HTTP exception for
`localhost`, `127.0.0.1`, `[::1]`, and `mcp.localhost`. Local hostnames must resolve to this
computer. The device profile directory depends on the environment:

- `DC_ENV=staging`: `~/.desktop-commander-device-staging`.
- `DC_ENV=development`: `~/.desktop-commander-device-dev`.
- Otherwise, including unset: `~/.desktop-commander-device`.

Each directory contains `device.json` and its MQTT credentials in `.mqtt`.
`npm run device:start:local` sets `DC_ENV=development`; `npm run device:start:staging`
sets `DC_ENV=staging`. `NODE_ENV` and `IS_STAGING` do not affect the profile directory.
The directory uses mode 0700 and files use 0600. The private key never leaves
the device. When the cached backend, user or device ID changes, the cached device ID
is invalid, or the key is missing, invalid, unsupported, or does not match its certificate,
startup removes the old local credentials and enrolls with a fresh key and certificate.
Before removal it attempts `/device/mqtt/revoke` only when the old credentials belong
to the current backend and have a valid device ID. The current token is never sent
to a cached backend origin. Revocation is best effort: a failure or an unsafe target
logs a warning and enrollment continues. The old certificate may remain active.
The backend still checks ownership; a new account cannot revoke another account's device.
A failed replacement enrollment keeps the new key for the next restart. An interrupted
reset is resumed before enrollment on the next startup. Valid matching credentials are reused.
Unreadable identity or certificate caches still require inspection. Session, lock and
filesystem errors stop enrollment. Only one process may enroll a profile at a time.
With `DEVICE_MQTT_V2_TRANSPORT_ENABLED` on, the device attempts to connect immediately.
If startup fails or an established connection drops, the device waits 10 seconds
before each of the first 10 retries. If the tenth retry fails, it waits five
minutes before each further retry. Each wait starts when the previous attempt
fails. A successful connection and subscription reset the count. Disabling
MQTT, signing out, or shutting down cancels the pending retry.

The broker defaults to `mqtts://a1vw7p0stdnykd-ats.iot.eu-west-1.amazonaws.com:8883`.
Set `MQTT_BROKER_URL` to override it; unset or empty values use the default for every backend.
Backend and device must use the same broker. Cached certificates for another broker are rejected.
Broker and certificate verification remain mandatory. MQTT shadow failure does not affect Broadcast readiness.
Supabase Presence remains part of device availability. MQTT readiness controls this
capability, without blocking Broadcast startup or reachability.

Run `node test/run-all-tests.js test-mqtt-config.js test-mqtt-shadow.js test-mqtt-doorbell.js test-mqtt-execution.js test-mqtt-rollouts.js mqtt-enrollment.test.js`
to build and check mutual TLS, shadow isolation, automatic nonblocking startup,
result persistence without MQTT publication, receipt telemetry and enrollment. These local fixtures do not prove
live AWS policy or fleet behavior.
