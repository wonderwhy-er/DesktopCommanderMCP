# Local command review (experimental, macOS only)

When a command matches the device owner's blockedCommands list, the user
can review it in chat and run it once. The blocklist never changes. AI-host
refusals and failed checks (parse errors, timeouts) are not eligible.

## Enable and test

Set DC_LOCAL_COMMAND_REVIEW=1 at server startup. Use an isolated Claude
Desktop configuration where printf is blocked. Restart Claude after
rebuilding and ask it to call start_process with command
"printf review-ok", shell /bin/bash, timeout_ms 1000, and open the review
if blocked. Click Allow once & Run: the panel shows review-ok and the
command stays blocked for the next call.

## How a human click is proven

1. start_process blocks the command and suggests review_device_call with
   the original arguments and resolved shell.
2. review_device_call rechecks current policy and opens the panel. It
   grants nothing.
3. On a trusted click, the panel calls the app-only prepare_reviewed_call.
   It rechecks policy and returns a random one-time code in the result's
   _meta only. Hosts give _meta to the panel, not to the model.
4. The panel calls the app-only approve_reviewed_call with only that code.
   The server takes the command, shell and matched rules from the code's
   record, never from the caller, deletes the code, rechecks that policy
   and matched rules are unchanged, and runs the command with only those
   rules skipped. Every other rule and check still applies.

Codes live in the issuing process's memory for 60 seconds and work once.
They are never written to disk, since the model can read files through
Desktop Commander. A code from another MCP process is refused; the panel
prepares and spends its code in one click, through its own connection.

Two layers stop the model from approving its own command: both tools are
app-only, and the code is only in _meta. A host that shows app-only tools
or _meta to the model must not get this feature; verify each host.

## Result recovery

The panel hands the result to the chat as model context and a follow-up
message. Completed runs are also recorded in the local tool history,
keyed by command, never by code. The panel gives a result reference for a
read-only get_recent_tool_calls query filtered by approve_reviewed_call,
which reads across local MCP processes. Never rerun a command just to
recover its result.

## Tests

npm run build
node test/run-all-tests.js --no-build test-local-command-review.js test-command-check-answers.js test-command-check-unreadable.js test-command-check-nesting.js test-default-shell-consistency.js
