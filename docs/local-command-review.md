# Local command review (experimental, macOS only)

The Local review widget reuses Remote's review UX and the Local MCP Apps
SDK bridge. It supports human consent for the device owner's configured
blocklist, not AI-host refusals or validator failures. Normal validation is
unchanged by default.

## Enable and test

Set DC_LOCAL_COMMAND_REVIEW=1 at server startup. Use the existing isolated
Claude Desktop dc-review-dev configuration, where printf is blocked.
Restart Claude after rebuilding and ask it to call start_process with
command "printf review-ok", shell /bin/bash, timeout_ms 1000, and open the
review if blocked. Click Approve & Run once, then accept the confirmation form inside the MCP client (if supported). Expect review-ok. A normal call must still be blocked.
Cancel either stage to test refusal.

## Stateless flow

- An eligible block suggests review_device_call with the original
  start_process arguments, including the resolved shell.
- review_device_call rechecks current policy and returns a display payload;
  it cannot execute. The widget keeps the operation and matched rules.
- The separate app-only approve_reviewed_call takes the displayed
  arguments and rule list. It does not take an approval boolean or an
  identifier for a pending operation. The server independently checks
  current policy and refuses changed rule matches or parser failures.
- Each invocation requires fresh host-mediated in-chat confirmation of the exact
  operation, then an unchanged-policy recheck and existing execution.
  No persistent blocklist edit. Host and OS restrictions still apply.
- No pending review map, durable storage, TTL, approval token, or service.
  The presentation identifier is only for widget state/analytics.
  A review can be opened in one process and approved in another. No
  wall-clock expiration of a displayed review; host persistence of the
  widget itself is outside our control. Reopening a panel after a restart
  may require host support for its original result or input.
- Cancel is a widget action; no backend operation has been authorized.
  The widget prevents duplicate clicks while active. A stateless server
  cannot enforce exactly-once use of a panel across reloads, but every
  execution requires a fresh in-chat approval, including repeated calls.
- App-only visibility is a host convention, not independently verified
  proof of a human click. The server requests form-mode MCP elicitation on the current tool call. Unsupported clients, refusals, cancellation, timeouts, and malformed responses cannot authorize execution. This relies on a trusted host presenting the form to the human, rather than an agent-supplied argument. There is no device-side popup.
- Only bounded printable ASCII commands, shells and rules are eligible,
  to keep the confirmation readable. The in-chat confirmation request times out if unanswered. Remote child servers remain excluded.

## Result recovery

The UI submits result context and a follow-up chat message. Some hosts
acknowledge the context update without exposing the result to the model.
Completed approval-tool responses are recorded in the existing bounded
local tool history and flushed before returning. The UI supplies a result
reference for a read-only get_recent_tool_calls query filtered by
approve_reviewed_call; this filter reads across local MCP processes. The
reference identifies a completed result, not a pending authorization.
History output is subject to the existing 4 KiB cap and retention limits.
Never rerun the operation just to recover a missing result.

## Tests

npm run build
node test/run-all-tests.js --no-build test-local-command-review.js test-command-check-answers.js test-command-check-unreadable.js test-command-check-nesting.js test-default-shell-consistency.js

Tests use isolated configuration and harmless commands, simulate host confirmation in isolated unit and MCP integration tests, and exercise two MCP clients in separate
processes. Actual Claude chat approval and host enforcement must still be tested by the user.
