# Local command review (experimental, macOS only)

This branch ports the Remote Human Review widget (from remote-dc-mcp
6eed6fa) to Local MCP, with a different server-side authorization flow.
It does not replay a host-blocked call, override host policy, or enable
Remote command approvals. Normal command validation is unchanged by default.

## Enable and test

For the development server, set the startup environment variable
DC_LOCAL_COMMAND_REVIEW=1. This is intentionally not a key writable through
set_config_value. The prototype is disabled unless that variable is set,
the server runs on macOS, and DC_REMOTE_DEVICE is not true.

For a harmless manual test, use an isolated test HOME and a test config
whose blockedCommands list includes printf. Do not use a privileged
command for the UI test. Connect a Claude Desktop dev MCP server to the
built dist/index.js with --no-onboarding and that environment. Ask Claude
to call start_process with command "printf review-ok", shell /bin/bash,
timeout_ms 1000. When DC returns a review ID, ask it to open the review.
The ported widget shows the command, resolved shell, and actual matched
rules. Press Approve & Run once, then approve the independent macOS dialog
yourself. The expected output is review-ok. A subsequent ordinary
start_process call is still blocked. Cancel either approval stage and
nothing executes.

## Flow and boundaries

- A real blocklist match creates a pending review tied to the exact parsed
  arguments, resolved shell, matching blocklist entries and policy snapshot.
- The model-accessible review_device_call accepts only the review ID.
  It does not execute or accept replacement arguments.
- The app-only approve_reviewed_call accepts only a review ID and decision.
  It consumes that review before awaiting anything. It cannot provide new
  command arguments. The widget can cancel the pending review.
- A native macOS dialog requires separate user consent, because private
  tool visibility and the origin field have not been verified to enforce
  human-only calls across supported MCP hosts. A caller knowing a review ID
  can request the dialog, but cannot supply the dialog decision as a tool
  argument. It is not a security sandbox against code with OS-level
  accessibility or automation privileges.
- After consent the internal startProcess implementation rechecks the
  exact command, allowing only the displayed rule entries, and continues
  validation of all other commands and nested shells. Parse errors and
  unknown/unseen commands remain ineligible. Policy changes, expiration,
  and duplicate approval requests are rejected. No persistent blocklist
  change is made. OS privileges, prompts and other restrictions still apply.
- The prototype permits only bounded printable ASCII commands, shells and
  rules to keep native approval text readable. The pending map is limited
  to 32 entries with a five-minute TTL; a native dialog times out.
- Remote child servers are excluded even if the setting is inherited.
  Remote still owns its own review tool registration. Do not synchronize
  the new Local review tools into the Remote model-facing registry.
- This is not a full command security boundary; existing user-managed
  settings, interactive processes, and OS permissions retain their original
  semantics. Do not ship the experimental switch without host-specific
  approval and compatibility review.

## Tests

npm run build
node test/run-all-tests.js --no-build test-local-command-review.js test-command-check-answers.js test-command-check-unreadable.js test-command-check-nesting.js test-default-shell-consistency.js

The approval tests mock only the native dialog response, use a harmless
blocked printf in an isolated test home, exercise real MCP registration and
cancellation, and never approve a real privileged command. Actual Claude
Desktop rendering and the real native consent interaction require a
human-in-the-loop test. New review telemetry contains decisions and result
status, not raw commands or pending IDs. Existing start_process telemetry
is unchanged.
