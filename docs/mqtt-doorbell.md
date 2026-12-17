# MQTT command delivery

`MQTT_V2_TRANSPORT_ENABLED` enables MQTT on the device. When MQTT is ready, the
device advertises `transport_mqtt_v1`. With `MQTT_V2_ON_DEVICE_EXECUTION_ENABLED`
also enabled, MQTT handles commands. Otherwise Broadcast handles them.
Both V2 flags default to off. The device ignores the previous rollout keys.
`received_from_backend` records `mqtt_command` or `broadcast_command` as the
operation and `selected` or `observed` as the outcome.

When the execution route and local executor are ready, the device checks for pending
calls. It emits `call_recovery_started` for each call it tries to recover. This check
runs on readiness, without continuous polling. A confirmed `call_claimed` identifies
the winning route as `mqtt`, `broadcast` or `recovery`. Join the events by `call_id`.
The device emits `tool_call_completed` with `success`, `tool_error`, `timeout` or
`exception` before writing the result.

With MQTT off and a known origin, each terminal write attempt emits
`publish_from_device` with operation `result_write`. The device reports
`result_saved`, `tool_error_saved` or `failure_saved` only when the database
updates exactly one row. It reports `no_matching_row` for zero rows,
`write_unconfirmed` for a missing or unexpected count, and `write_failed` for a
database error. If the device then saves a failure message, the same `call_id`
also gets `failure_saved`.

This receiver accepts the three required identifiers plus the optional legacy
`IS_MQTT_EXECUTION_ENABLED` boolean for compatibility with existing backend publishers.
That field is ignored by command handling and omitted from telemetry.
It rejects packets containing `expires_at`, `notification_id`, `attempt_number`, or any other extra field.
Broadcast retains its database-time conditional claim, ambiguous-claim readback and
recovery, with duplicate suppression. Every valid MQTT receipt is observed, including retries, with
`transport`, `call_id`, a unique observation ID and a UTC timestamp.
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
With `MQTT_V2_TRANSPORT_ENABLED` on, the device attempts to connect immediately.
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

Run `node test/run-all-tests.js test-mqtt-config.js test-mqtt-shadow.js test-mqtt-doorbell.js mqtt-enrollment.test.js`
to build and check mutual TLS, shadow isolation, automatic nonblocking startup,
result persistence without MQTT publication, receipt telemetry and enrollment. These local fixtures do not prove
live AWS policy or fleet behavior.
