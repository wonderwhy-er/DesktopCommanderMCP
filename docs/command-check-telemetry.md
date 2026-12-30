# Command validation telemetry

`server_command_check_outcome` records one completed enforcement check for a
`start_process` call, in both standalone and remote device MCP. The existing
`server_start_process` attempt event is unchanged. The new event is independent
of whether the OS subsequently starts a process or the process succeeds.

| Field | Meaning |
| --- | --- |
| `verdict` | `allowed`, `unseen` (allowed but some programs cannot be inspected), `blocked`, `failed` (validator could not complete) |
| `execution_lane` | `local` or `remote` |
| `shell_type`, `shell_name`, `wsl_host` | Outer shell grammar, known shell name, WSL host flag |
| `submitted_executable` | Allowlisted first-word lexical hint; not a second validation result |
| `detected_executable`, `matched_blocked_rule`, `reader_type` | On blocked: actual normalized match, exact known rule, matching reader grammar (may be nested) |
| `failure_category`, `parse_error_code`, `reader_type` | On failed: fixed categories; parser code only for recognized messages, otherwise other |
| `unseen_count` | Number of unseen programs for unseen verdicts |
| `command_length`, `multiline`, `has_heredoc_marker`, `has_parenthesis` | Input shape, not command contents or syntax classification |
| `check_duration_ms` | Time spent in the validator, excluding terminal execution |
| `tool_name` | start_process |

Common telemetry fields (platform, app version, client, timestamp and
installation identifier) come from the existing capture pipeline.

The denial rate among completed checks is (blocked + failed) / all outcome
events. Count blocked and failed separately and group by agent version, shell,
lane, submitted executable, detected executable and matched rule. An allowed
or unseen verdict is not a successful execution. A denial is not necessarily
a false positive: these dimensions identify candidates for investigation.
Calls rejected by the AI client before dispatch, invalid tool arguments,
and checks that never complete do not emit this event.

## Privacy and delivery

The new event does not send original command text, arguments, arbitrary parser
errors, private executable names, custom rule text, paths or hashes. Only an
explicit public executable vocabulary and fixed parser error codes are sent;
unrecognized names/rules are bucketed as `other`. Inspect an exact command
only through a separately authorized diagnostic workflow. The event uses the
existing opt-out and fire-and-forget telemetry path and does not change policy,
parse a second time, or wait for telemetry delivery. It is not a durable audit
record; missing or opted-out telemetry is not a successful check.
