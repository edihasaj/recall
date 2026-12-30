# Recall setup instructions for AI coding agents

These are instructions for you, an AI coding agent, to set the human up on Recall. Read them once, then act on them. The human who handed you this document wants you to do the setup, not to explain it back to them.

## 1. Decide which path to set up

| Path | Use it when | What you will set up |
| --- | --- | --- |
| Install local Recall and hooks | The human wants memory available to local coding agents on this machine. | The Recall CLI, local MCP connection, and lifecycle hooks for detected agent runtimes. |
| Connect Recall Cloud MCP | A web or remote agent needs access to memories already synced to Recall Cloud. | A hosted MCP connection for the selected agent. |
| Connect Recall Cloud sync | The human wants this machine's local Recall memories available on their Cloud workspace and other devices. | A per-device sync token and background sync service. |

Ask one short question only if the human's intent is unclear. Local Recall is the useful default when they want a coding agent on this machine to remember their rules. Cloud sync and hosted MCP are optional.

## 2. Install and authenticate

### Local Recall

On macOS, install the signed app with Homebrew:

```bash
brew tap edihasaj/tap
brew trust --cask edihasaj/tap/recall
brew install --cask edihasaj/tap/recall
```

Then run `recall setup --yes` and `recall doctor` as described below. Homebrew 7+ requires the trust command; if it is unavailable, run `brew update` first.

On macOS or Linux, the installer uses npm and configures Recall:

```bash
curl -fsSL https://recallmemory.dev/install.sh | bash
```

Or install the CLI with Node.js 22 or later:

```bash
npm i -g @edihasaj/recall
```

On Windows, install Node.js 22 or later, then run the PowerShell installer:

```powershell
irm https://recallmemory.dev/install.ps1 | iex
```

Local Recall needs no account or API key for its common path.

### Recall Cloud

Sign in or create an account at <https://app.recallmemory.dev/login>. The signed-in Setup page is <https://app.recallmemory.dev/onboarding>; device and agent tokens are managed at <https://app.recallmemory.dev/connect>.

Create a device token in the portal only when the human has chosen Cloud sync or hosted MCP. Device tokens are shown once. Never ask the human to send a token, password, passphrase, or other secret in chat. For Cloud sync, the official installer asks for the device token in a hidden terminal prompt. For hosted MCP, use the host's secret storage; if it has no secret store, only put the token in a current-user-owned configuration file with mode `0600`.

## 3. Set up the selected path

### Local Recall and hooks

Run:

```bash
recall setup --yes
recall doctor
```

`recall setup --yes` configures local MCP and lifecycle hooks for supported runtimes it detects. Do not add a second MCP entry unless the human asks for a separate configuration.

### Recall Cloud MCP

Open the portal's Connect page, create a read-only token for the chosen agent, and configure that agent's MCP settings with the portal's hosted MCP details:

- MCP URL: `https://api.recallmemory.dev/v1/mcp`
- Authorization header: `Bearer <device-token>`

Use the host's secret store when available. Do not print the token, put it in source control, or paste it into chat. Read-only access is the appropriate default; add write access only when the human requests it.

### Recall Cloud sync

In the signed-in portal, choose the desired mode and select **Create setup command** on Setup, or open Connect and choose **Show setup command**. The portal creates a device token and displays the matching installer command. The token is shown only once.

Run the displayed command in a terminal on the machine with the local Recall database. The verified installer commands are:

```bash
curl -fsSL https://app.recallmemory.dev/install.sh | sh
```

```powershell
irm https://app.recallmemory.dev/install.ps1 | iex
```

When prompted, enter the device token directly into the hidden terminal prompt. Do not place it in a command argument, environment variable, chat, or repository. The installer sets up the sync service and runs every five minutes.

## 4. Verify the setup

For local Recall, run:

```bash
recall doctor
```

Confirm that the selected coding agent has the Recall MCP connection and, when that runtime supports hooks, Recall's setup reports the lifecycle integration. If a supported agent was closed during setup, restart it and check again.

For Cloud sync, confirm the device changes from **Pending** to **Connected** on the portal's Setup or Connect page after its first sync. Sync runs every five minutes. Keep private memories local unless the human intentionally selects them for sync.

For hosted MCP, make one read-only memory query from the selected agent and confirm it returns only memories available to that workspace. Do not copy private memory text into logs or a different workspace.

## 5. Read next

- [Recall overview and supported setup paths](https://recallmemory.dev/llms.txt)
- [Recall Cloud privacy and sync modes](https://github.com/edihasaj/recall/blob/main/docs/private-cloud.md)
- [Recall Cloud configuration and sync behavior](https://github.com/edihasaj/recall/blob/main/docs/configuration.md#recall-cloud-sync-optional)
- [Connect an agent to Recall Cloud MCP](https://github.com/edihasaj/recall-cloud/blob/main/docs/connect-mcp.md)
- [Recall Cloud portal](https://app.recallmemory.dev/)
