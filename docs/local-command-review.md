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
review if blocked. The panel explains the matched blocklist rules. For the
isolated development connector only, set DC_LOCAL_REVIEW_FIXTURE=1 at
startup and review the exact command below (shell /bin/bash):

    printf "hello from review test\n"

Allow once & Run becomes available for that fixture only. It invokes
a fixed /usr/bin/printf subprocess with literal arguments and no shell,
returns its actual output, and never changes the blocklist. Other
operations remain unavailable. This is a fixed integration fixture,
not a general command-exception authorization mechanism.

Edit blocked commands requests the existing configuration editor via
chat without modifying settings.

## Stateless flow

- An eligible block suggests review_device_call with the original
  start_process arguments, including the resolved shell.
- review_device_call rechecks current policy and returns a display payload;
  it cannot execute. The widget keeps the operation and matched rules.
- The separate app-only approve_reviewed_call takes the displayed
  arguments and rule list. It does not take an approval boolean or an
  identifier for a pending operation. The server independently checks
  current policy and refuses changed rule matches or parser failures.
- The experimental app-only callback returns a connectivity receipt by
  default. The separate opt-in fixture mode runs only the fixed harmless
  development subprocess. The internal consent-gated execution path is
  not exposed as a general executing MCP callback.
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
  proof of a human click. No extra confirmation protocol or device popup
  is used. General one-time exception execution is not enabled by this test.
- Only bounded printable ASCII commands, shells and rules are eligible.
  Remote child servers remain excluded.

## Result recovery

The UI can submit result context and request a follow-up chat message. The host may require the user to send a prepared draft; a successful message request does not prove that the assistant received it. Some hosts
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

Tests use isolated configuration, exercise the existing internal consent gate, and verify a non-executing callback and result recovery across two MCP processes. Claude host enforcement remains unverified.
