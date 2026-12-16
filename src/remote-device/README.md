# Desktop Commander Remote MCP

Desktop Commander Remote MCP lets web-based AI clients such as **ChatGPT** and **Claude** use Desktop Commander tools on your computer. The Remote Device is a local process that connects your machine to the Desktop Commander Remote MCP service; commands still execute locally under your user account.

## Quick start

### Prerequisites

- Node.js 18 or newer
- A Desktop Commander account
- An AI client that can connect to the Desktop Commander Remote MCP

### 1. Start the Remote Device

The recommended command is:

```bash
npx @wonderwhy-er/desktop-commander@latest remote
```

If Desktop Commander is installed globally, the shorter equivalent is:

```bash
desktop-commander remote
```

### 2. Authenticate

On first run, Desktop Commander starts an OAuth device-authorization flow:

1. A browser window opens to the verification page.
2. Confirm that the verification code matches the code printed in your terminal.
3. Sign in and authorize the device.
4. The local Remote Device connects automatically.

If the browser does not open, use the verification URL and code printed in the terminal.

The authenticated device session is saved to:

```text
~/.desktop-commander-device/device.json
```

In this release, `DC_ENV=staging` and `DC_ENV=development` do **not** yet select
separate session folders. The file records the trusted MCP server and Supabase
endpoint so credentials cannot silently be reused when switching backends.

On POSIX systems, the file is created with mode `0600` (read/write for the owning user only). On Windows, this code does not set a custom owner-only ACL; access is governed by the Windows filesystem permissions for the user profile. Restarting the Remote Device normally reuses this saved session, so browser authorization is not required on every start.

### 3. Connect your AI

Open **[mcp.desktopcommander.app](https://mcp.desktopcommander.app)** and follow the connection instructions for your AI client. Once both the AI connection and the local Remote Device are active, the AI can use Desktop Commander tools on your computer.

### 4. Keep the Remote Device running

The local process must be running for remote tool calls to reach your computer.

- Press `Ctrl+C` to stop it temporarily.
- Start the same `remote` command again to reconnect.
- Stopping the process does not remove saved credentials or revoke the device.

## How it works

The request path is:

```text
AI client → Desktop Commander Remote MCP → Remote Device → local Desktop Commander MCP server
```

The Remote MCP service forwards tool calls to the connected device. The local Desktop Commander MCP server executes them and returns the result through the same connection.

## Device API rollout

Deploy [Remote MCP #198](https://github.com/desktop-commander/remote-dc-mcp/pull/198)
before enabling `BACKEND_DEVICE_API_ENABLED` in the existing user rollouts.
The setting replaces the earlier claim-only experiment.

| Setting | Connection |
| --- | --- |
| Missing or 0% | Direct Supabase access |
| 1–99% | Remote MCP for the selected users |
| 100% | Remote MCP for all users |

Profile overrides take precedence. In backend mode, Remote MCP handles session
checks and refresh, registration, status, capabilities, pending calls, claims,
recovery, results and the shutdown write. The private WebSocket carries
Broadcast and Presence through Remote MCP. Backend errors never select a direct
retry. MQTT command delivery and telemetry destinations are unchanged.

The device checks its rollout at startup, on returned calls and every 30 minutes.
A route change reconnects the socket. An old call cannot restore direct access
without confirmation from the server. Set the percentage to 0 and remove any
enabled overrides to roll back. Wait for running devices to refresh before
removing server support.

When `/api/mcp-info` advertises `deviceBackendApi`, an expired session refreshes
through Remote MCP before the user setting is known. The same applies to
`remote --logout`. The signed-out `remote --report` check measures the path
from Remote MCP to Supabase. Older servers keep the direct checks.

## Session persistence

Session persistence is enabled by default. `MCP_SERVER_URL` must use HTTPS and
point to `desktopcommander.app` or any depth of subdomain, such as
`staging-mcp.desktopcommander.app` or `mcp.dev.desktopcommander.app`. Local
development also permits HTTP or HTTPS on `localhost`, `127.0.0.1`, `[::1]`, and
`mcp.localhost`. Unrelated domains, embedded credentials, paths, queries, and
fragments are rejected.

Authentication requests refuse HTTP redirects. Supabase configuration accepts
only these HTTPS project endpoints:

- supabase1: `https://olvbkozcufcbptfogatw.supabase.co`
- supabase2: `https://xnalhwxchxhthlmzkhal.supabase.co`
- supabase3: `https://example.supabase.co`

Other projects, subdomains, non-default ports, paths, and local hosts are rejected,
including when `MCP_SERVER_URL` is local. A trailing slash is accepted and normalized.
Moving between the allowed endpoints still requires re-pairing because saved
session bindings compare the complete MCP and Supabase endpoints.

A saved session is bound to its original MCP and Supabase endpoints. Switching
to another backend requires browser authorization; a rejected saved session is
kept until the new pairing succeeds. Legacy sessions saved before endpoint
binding continue to work only with the original default MCP/supabase1 pair;
legacy sessions from custom/staging backends must be paired once again. For an unbound
custom session, the CLI also refuses `remote --logout` rather than sending
credentials to an unverified backend; revoke it from the original dashboard.

To require browser authorization on every start, run:

```bash
npx @wonderwhy-er/desktop-commander@latest remote --no-persist-session
```

## Stop, logout, revoke, or disconnect

These actions affect different parts of the Remote MCP connection:

| Action | What it does | Saved local credentials | Server-side device authorization |
| --- | --- | --- | --- |
| Press `Ctrl+C` | Takes this computer offline until you start the Remote Device again | Kept | Kept |
| `remote --logout` | Revokes this device and its MQTT certificates, then removes saved credentials | Removed after server confirmation | Revoked |
| **Revoke** the device in the Remote MCP dashboard | Invalidates that device authorization on the server | May still exist locally | Revoked |
| Disconnect/remove the Remote MCP connector in your AI client | Removes that AI client's connection to Remote MCP | Kept | Device authorization is unchanged |

### Log out and remove this device

Run:

```bash
npx @wonderwhy-er/desktop-commander@latest remote --logout
```

Logout calls `POST /device/revoke` using the saved session. The backend revokes the
AWS MQTT certificates and device session, asks an online connector to stop, and deletes
the device registration. Once the backend confirms completion, logout removes
`device.json`, `.mqtt/identity.json` (the private key), and `.mqtt/certificate.json`.
The next start requires device identification and browser pairing from scratch, then
generates a new MQTT key and certificate. Normal restarts reuse the saved credentials.

Use the same `MCP_SERVER_URL` and profile as the running device. Logout waits for
in-flight enrollment and saves under their existing locks. The backend requests
shutdown for an online connector; stop an offline or still-starting connector manually.

Logout needs backend connectivity. A failed or unconfirmed revoke returns an error
and keeps credentials for retry. If the saved session is expired, logout refreshes it
once. If it is missing or invalid, revoke the device in the dashboard before manually
removing its local files. The backend must support the `mqtt_revoked: true` confirmation
before this version of the desktop logout is released.

## CLI reference

Show the built-in help:

```bash
npx @wonderwhy-er/desktop-commander@latest remote --help
```

The `-h` alias is also supported.

| Option | Purpose |
| --- | --- |
| `--logout` | Revoke this device and its MQTT certificates, then remove local credentials |
| `--no-persist-session` | Do not reuse or save authentication for this run |
| `--disable-no-sleep` | Do not prevent sleep while the Remote Device is running |
| `--debug` | Enable verbose debug logging |
| `-h`, `--help` | Show CLI help |

Common examples:

```bash
# Start normally
npx @wonderwhy-er/desktop-commander@latest remote

# Start with verbose diagnostics
npx @wonderwhy-er/desktop-commander@latest remote --debug
```

```bash
# Start without saving/reusing the session
npx @wonderwhy-er/desktop-commander@latest remote --no-persist-session

# Revoke this device and remove saved credentials
npx @wonderwhy-er/desktop-commander@latest remote --logout
```

### Sleep behavior on macOS

By default, the Remote Device uses macOS `caffeinate` while it is running so the machine does not go to sleep and unexpectedly become unavailable. To disable that behavior:

```bash
npx @wonderwhy-er/desktop-commander@latest remote --disable-no-sleep
```

## Troubleshooting

### The browser did not open during authentication

Use the verification URL and code printed in the terminal. The OAuth device flow does not require a local callback server.

### The device shows offline

Make sure the terminal running the Remote Device is still open. Restart:

```bash
npx @wonderwhy-er/desktop-commander@latest remote
```

A normal restart reuses saved credentials. If the device authorization was revoked or is no longer valid, the CLI will require authorization again.

### I want to switch accounts or start with fresh authentication

Revoke this device and remove its saved credentials:

```bash
npx @wonderwhy-er/desktop-commander@latest remote --logout
```

Successful logout also revokes the old device and its MQTT certificates; pair again on the next start.

### I need more diagnostic output

Start with verbose logging:

```bash
npx @wonderwhy-er/desktop-commander@latest remote --debug
```

### My AI client cannot reach the device

Check both sides of the connection:

1. The local Remote Device process is running.
2. The device appears connected in the Remote MCP dashboard.
3. The Remote MCP connector is still connected in your AI client.
4. If needed, restart with `--debug` and inspect the local output.

Do not revoke and reauthorize the device as a generic first troubleshooting step when the device is online and ordinary calls work.

## Development

For contributors working from the repository:

```bash
git clone https://github.com/wonderwhy-er/DesktopCommanderMCP.git
cd DesktopCommanderMCP
npm install
npm run build
node dist/index.js remote --debug
```

You can also run the Remote Device source directly:

```bash
npm run device:start
```

Or run it with automatic restart during development:

```bash
npm run device:start:dev
```

These contributor commands are separate from the recommended end-user command, `npx @wonderwhy-er/desktop-commander@latest remote`.

## Security and history

- **Local execution:** tool calls execute on your computer under your user permissions.
- **Explicit availability:** remote calls can reach the computer only while the Remote Device is running and connected.
- **Authentication:** the device uses OAuth authentication to connect to the Remote MCP service.
- **Local history:** the local Desktop Commander MCP server records tool-call history on the device. See [Local tool history and audit logs](../../README.md#local-tool-history-and-audit-logs) for storage locations and retention behavior.
- **Remote retention:** the Remote MCP service temporarily stores tool arguments and results in `mcp_remote_calls` so calls can be routed and completed. Terminal rows are automatically swept shortly after completion (eligible for deletion after one minute, with a one-hour creation-time backstop), so they are not kept as a long-term historical audit log.

For general support, see the [Desktop Commander README](../../README.md) and [GitHub issues](https://github.com/wonderwhy-er/DesktopCommanderMCP/issues).
