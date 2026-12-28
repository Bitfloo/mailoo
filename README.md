# Mailoo

[![standard-readme compliant](https://img.shields.io/badge/readme%20style-standard-brightgreen.svg?style=flat-square)](https://github.com/RichardLitt/standard-readme)
[![license](https://img.shields.io/github/license/bitfloo/mailoo.svg?style=flat-square)](LICENSE)
[![CI](https://img.shields.io/github/actions/workflow/status/bitfloo/mailoo/ci.yml?event=pull_request&style=flat-square&label=CI)](https://github.com/bitfloo/mailoo/actions/workflows/ci.yml)
[![M8ven](https://m8ven.ai/badge/mcp/bitfloo/mailoo?variant=verified)](https://m8ven.ai/mcp/bitfloo/mailoo)

Mailoo is an open-source MCP server you run yourself to connect AI assistants and agents to multiple email accounts over IMAP and SMTP.

- **Find what you need** — search and read email, threads, and attachments across accounts.
- **Act on email** — prepare drafts, reply, and schedule messages through your assistant or agent.
- **Choose your setup** — guided setup for Claude Desktop or Cursor, or a standard MCP connection for your own agent.

Maintained by [Bitfloo](https://github.com/Bitfloo), forked from [email-mcp](https://github.com/codefuturist/email-mcp). Licensed under [LGPL-3.0-or-later](LICENSE); see [NOTICE](NOTICE) for attribution.

## Quickstart for Claude Desktop or Cursor

Install [Node.js](https://nodejs.org/) **24 or newer** and [prepare your email account](docs/authentication.md) first, including an app password if your provider requires one. Then run these commands in a terminal:

```bash
npx -y @bitfloo/mailoo@latest account add
npx -y @bitfloo/mailoo@latest config edit
npx -y @bitfloo/mailoo@latest install
```

In `config edit`, press Enter to keep the rate limit (10 for a new config), then choose **Yes** for `Read-only mode? (disables all write operations)`. This saves read-only mode in TOML. Choose your client in the installer, restart it, and ask: **“Summarize up to five unread emails. Include each sender, subject and any requested next step. Ask which account to use if needed.”**

The wizard prints a read-only/core manual client entry; the installer does not apply those environment overrides. This guided path uses the read-only setting you saved in TOML. With untouched default settings, the installer's entry runs writable/full.

[Follow the guided setup and check your first result →](docs/getting-started.md#quickstart-for-claude-desktop-or-cursor)

## Quickstart for agent builders

With Node.js **24 or newer** and [account credentials ready](docs/authentication.md), create a local account using `npx -y @bitfloo/mailoo@latest account add`. Connect your MCP client over stdio:

```json
{
  "mcpServers": {
    "mailoo": {
      "command": "npx",
      "args": ["-y", "@bitfloo/mailoo@latest", "stdio"],
      "env": { "MCP_EMAIL_READ_ONLY": "true", "MCP_EMAIL_TOOLSET": "core" }
    }
  }
}
```

Initialize the connection, list tools, then call `list_accounts`, `list_emails`, and `get_email` with the returned account name and message ID.

[Follow the MCP request sequence and inspect its results →](docs/getting-started.md#quickstart-for-agent-builders)

Both quickstarts configure read-only access for the first read. The walkthrough also covers [feature requirements and fallbacks](docs/getting-started.md#feature-requirements-and-fallbacks), including AI triage, local calendars, ManageSieve, and experimental OAuth.

To enable writes later, run `config edit`, keep the rate limit, and choose **No** for read-only mode; for the builder entry, set `MCP_EMAIL_READ_ONLY` to `"false"`. Restart the server after either change. Request sending or changes explicitly when you intend them. You can request a `dryRun: true` preview separately; Mailoo does not require a preview before sending.

Mailoo connects to the mail servers you configure. Your MCP client and its model provider receive the mail content you request. Optional TypeSafe classification and webhooks send data to their configured services when enabled. Usage reporting is off by default. See [Capabilities & data flows](#capabilities--data-flows) for destinations and fields.

## Highlights

Up to 57 tools across `full`, `core`, and `minimal` profiles, up to 7 prompts, and 6 resources. Includes calendar and reminders, scheduling, ManageSieve filters, and optional AI triage. See [API](#api) for tools and [`docs/tools.md`](docs/tools.md) for behaviour and limits.

| Feature | In this tree |
|---------|:------------:|
| Multi-account IMAP/SMTP | ✅ |
| Send / reply / forward (with `dryRun` preview) | ✅ |
| Drafts & templates | ✅ |
| Provider-aware labels & bulk ops | ✅ |
| Schedule future emails | ✅ |
| Real-time IMAP IDLE watcher | ✅ |
| AI triage with presets | ✅ |
| Desktop & webhook alerts | ✅ |
| Calendar (ICS, Apple Calendar/Reminders) | ✅ |
| Email analytics | ✅ |
| OAuth2 (Gmail / M365) | ✅ _experimental_ |
| Guided setup wizard | ✅ |
| ManageSieve (server-side filters) | ✅ |
| Sender auth headers (SPF/DKIM/DMARC) | ✅ |
| Toolset profiles (`full` / `core` / `minimal`) & GBNF small-LLM ergonomics | ✅ |
| MCP `outputSchema` & `structuredContent` | ✅ |

## Table of Contents

- [Highlights](#highlights)
- [Quickstart for Claude Desktop or Cursor](#quickstart-for-claude-desktop-or-cursor)
- [Quickstart for agent builders](#quickstart-for-agent-builders)
- [Security & Sandboxing Architecture](#security--sandboxing-architecture)
- [LLM Ergonomics & Toolset Profiles](#llm-ergonomics--toolset-profiles)
- [Docs](#docs)
- [Background](#background)
- [Install](#install)
- [Usage](#usage)
- [Capabilities & data flows](#capabilities--data-flows)
- [API](#api)
- [Maintainers](#maintainers)
- [Contributing](#contributing)
- [Attribution & License](#attribution--license)

## Security & Sandboxing Architecture

Policy and how to report a vulnerability: **[SECURITY.md](SECURITY.md)**.

Mailoo applies controls to specific network, filesystem, and tool operations. It also labels untrusted mail for the model. Those labels do not guarantee how an LLM will respond to instructions inside an email.

![Mailoo Architecture](docs/assets/mailoo-architecture.svg)

**Enforced operation controls:**

- **Zero Shell Execution (`execFile` only)** — Native OS integrations (macOS `osascript` for Calendar/Reminders/notifications, Linux `notify-send`, Windows `powershell`, and crontab installation) invoke `child_process.execFile` with argument arrays (`shell: false`), avoiding shell parsing of arguments.
- **SSRF & DNS-Rebinding Protection (`net.BlockList`)** — Outbound alert webhooks validate URLs against an IPv4/IPv6 `net.BlockList` covering loopback, RFC 1918 private ranges, link-local/cloud metadata (`169.254.169.254`, `100.100.100.200`), CGNAT, NAT64, 6to4, and reserved prefixes both at configuration time and at socket connection time (`createWebhookConnectLookup`), preventing DNS-rebinding attacks (`src/safety/validation.ts`).
- **Symlink-Free Write Containment (`savePath`)** — Attachment and `.eml` exports via `savePath` are strictly confined to the working directory, walk every path segment with `lstat`, refuse hidden dotfiles and OS persistence directories (`Library/LaunchAgents`, `.ssh`, `.gnupg`), and open targets with `O_CREAT | O_EXCL | O_NOFOLLOW` under a **50 MiB** cap (**5 MiB** inline base64 cap). An `.eml` export is capped by its own size; an attachment by its encoded size in the message, which for base64 runs above the file size ([details](docs/tools.md#download_attachment)).
- **Strict Credential File Permissions (`0600`)** — `config.toml` is written and verified with mode `0600` inside a `0700` config directory (`$XDG_CONFIG_HOME/mailoo/config.toml`). Passwords and message bodies are redacted from the JSONL write audit log (`src/safety/audit.ts`).
- **TLS & STARTTLS Verification** — `tls` enforces implicit TLS with certificate verification (`verify_ssl = true` by default); `starttls` fails closed if the server does not advertise `STARTTLS`. Turning both off is accepted only for a loopback host. ManageSieve refuses `AUTHENTICATE PLAIN` over unencrypted sockets without `STARTTLS`.
- **Operational Guardrails (`MCP_EMAIL_READ_ONLY`, `MCP_EMAIL_TOOLSET`, `dryRun`)** —
  - `MCP_EMAIL_READ_ONLY=true` disables all write tools, background watchers, hooks, and schedulers at startup, exposing only the 31 read-only tools.
  - `MCP_EMAIL_TOOLSET=full|core|minimal` scopes the registered tool surface to match the agent's capability tier and context budget.
  - `dryRun: true` on high-risk tools (`send_email`, `reply_email`, `forward_email`, `send_draft`, `delete_email`, `bulk_action`, `delete_mailbox`, `sieve_put_script`, `sieve_delete_script`) validates all parameters and account resolution and returns a `[DRY RUN]` preview without modifying server state.
- **Per-Account Rate Limiting** — `rate_limit` (default 10 sends/minute) enforces an independent token bucket per account (`src/safety/rate-limiter.ts`). Buckets live in memory, so each server process and each `mailoo scheduler check` run counts on its own.

**Untrusted-content labels:** Email subjects, sender headers, bodies, previews, and authentication results are wrapped in `<<<UNTRUSTED_EXTERNAL_CONTENT>>>` … `<<<END_UNTRUSTED_EXTERNAL_CONTENT>>>` delimiters. Mailoo strips forged copies of these markers from the payload before wrapping it. This fencing identifies external content as data for the receiving model; it is not a sandbox for model behaviour or a guarantee against prompt injection.

## LLM Ergonomics & Toolset Profiles

Mailoo is designed to work across both frontier models (Claude, GPT, Gemini) and local/small 3B–8B parameter models (`llama.cpp` GBNF grammars, Ollama, vLLM):

- **Toolset Profiles (`MCP_EMAIL_TOOLSET` / `settings.toolset`)**:
  - `full` *(default)* — All **57 tools** (**31** in `read_only` mode), including Calendar, Reminders, ManageSieve, Watcher, Scheduler, Templates, Contacts, and Analytics.
  - `core` — **19 tools** (**10** in `read_only` mode) covering core email workflows (`accounts`, `mailboxes`, `emails`, `threads`, `send`, `drafts`, `manage`, `bulk`, `attachments`, `health`).
  - `minimal` — **14 tools** (**8** in `read_only` mode) tailored for 3B–4B models with tight context budgets (`accounts`, `mailboxes`, `emails`, `send`, `manage`, `health`).
- **Optional `account` & Smart Account Resolution** — When only a single account is configured or `default_account` (`MCP_EMAIL_DEFAULT_ACCOUNT`) is set, the `account` parameter is completely optional across tools. Account lookup also matches case-insensitively by profile name or email address (e.g., passing `"you@example.com"` resolves the matching account), and returns actionable error messages listing valid accounts (`name (email)` pairs) when ambiguous.
- **Lossless Parameter Normalization & GBNF Compatibility** — Single-message tools accept `emailId`, `id`, or `email_id` as either string or integer (`42` or `"42"`). Batch tools (`get_emails`, `bulk_action`) accept string or numeric ID arrays (`["42", "43"]` or `[42, 43]`). `list_emails` and `search_emails` accept both `hasAttachment` and `has_attachment`. All Zod schemas avoid regex lookaheads so `llama.cpp` GBNF grammar compilation succeeds without errors.
- **Context Window Protection** — `get_email` and `get_thread` default to `format="text"` and enforce a default `maxLength` of `20000` characters (appending a clear truncation notice when exceeded) so large HTML newsletters never overflow small context windows.
- **MCP `outputSchema` & `structuredContent`** — Tools declare structured `outputSchema` contracts and return machine-readable `structuredContent` alongside human-readable text blocks.
- Outgoing attachment paths must be regular files under the working directory or home — [Security considerations](SECURITY.md#security-considerations)

## Docs

| Topic | Where |
|-------|--------|
| First account, Claude Desktop / Cursor, and an agent's first MCP calls | [docs/getting-started.md](docs/getting-started.md) |
| IMAP credentials, Gmail / iCloud app passwords, and experimental Google / Microsoft OAuth | [docs/authentication.md](docs/authentication.md) |
| Sent APPEND, IMAP4rev2, Sieve, `read_only`, reconnect backoff, stdio EOF, shutdown, one mailbox writer per machine | [docs/configuration.md](docs/configuration.md) |
| `savePath`, search dates, `get_email_security`, sieve tools, send/draft attachments, RFC 2047, protected folders, busy-mailbox timeout, `bulk_action` ids, calendar attachment saves | [docs/tools.md](docs/tools.md) |
| Performance notes | [docs/performance-roadmap.md](docs/performance-roadmap.md) |

## Background

Most MCP email implementations provide only basic read/send. This server aims to be a full-featured email client for AI assistants, covering the entire lifecycle: reading, composing, managing, scheduling, and analyzing email — all from a single MCP server.

Key design decisions:

- **XDG-compliant config** — TOML at `~/.config/mailoo/config.toml`
- **Multi-account** — Operate across multiple IMAP/SMTP accounts simultaneously
- **Layered services** — Business logic is decoupled from MCP wiring for testability
- **Provider auto-detection** — Gmail, Outlook, Yahoo, iCloud, Fastmail, ProtonMail, Zoho, GMX

## Install

Requires [Node.js](https://nodejs.org/) ≥ 24.

Before opening the wizard, [prepare your provider credentials](docs/authentication.md). For a complete first run, choose the [Claude Desktop / Cursor](#quickstart-for-claude-desktop-or-cursor) or [agent builder](#quickstart-for-agent-builders) quickstart.

```bash
npx -y @bitfloo/mailoo@latest account add
```

That writes the local config and prints an MCP client snippet. The same package runs the server and the other commands:

```bash
npx -y @bitfloo/mailoo@latest
npx -y @bitfloo/mailoo@latest test
```

`npx -y @bitfloo/mailoo@latest` with no subcommand starts the MCP server over stdio. Keep the `@latest` tag: npx then checks the registry on every start, while a bare package name runs any copy installed globally or in the current project, however old. Or install the `mailoo` command:

```bash
npm install -g @bitfloo/mailoo
# or
pnpm add -g @bitfloo/mailoo
# or, without a global install:
pnpm dlx @bitfloo/mailoo account add
```

### From a clone

Building this repository needs [pnpm](https://pnpm.io) 12 (the `packageManager` version in `package.json`):

```bash
git clone https://github.com/Bitfloo/mailoo.git
cd mailoo
pnpm install && pnpm build
node dist/main.js account add
```

### Docker

The running image needs Docker, not Node on the host. Create the config first with `npx -y @bitfloo/mailoo@latest account add` (or write the TOML by hand), then mount that directory into the container.

The image is `ghcr.io/bitfloo/mailoo`, built for linux/amd64 and linux/arm64. Version tags are bare semver (no `v` prefix); `latest`, `alpine` and the `-bookworm` / `-alpine` variants are published too. The `0.3` tag follows the newest 0.3.x release. Production setups should pin the full version from the release (it matches the npm version) or the image digest.

```bash
docker pull ghcr.io/bitfloo/mailoo:0.3
```

To build from a clone instead (`docker-compose.yml` uses `build: .`):

```bash
docker build -t ghcr.io/bitfloo/mailoo .
```

> **Note:** The server uses stdio transport. Config is created on the host
> (`npx -y @bitfloo/mailoo@latest account add`, or a hand-written TOML) and mounted into the container.

Installing or starting Mailoo does not send a usage report. An install count stays off until `MAILOO_INSTALL_COUNTER` is `1`, `true`, `on`, or `yes` (any letter case, surrounding spaces ignored) and `MAILOO_INSTALL_COUNTER_URL` is set. The POST body is only `product`, `version`, `event` (`install`), and `node_major`. Unset, `0`, `false`, `no`, or `off` keeps it off. Full rules: [Install count](#install-count).

## Usage

Commands below use `npx -y @bitfloo/mailoo@latest`. A global install accepts the same subcommands as `mailoo`. From a clone, after `pnpm build`, those subcommands are `node dist/main.js` (see [From a clone](#from-a-clone)).

### Setup

```bash
# Add an email account interactively (recommended)
npx -y @bitfloo/mailoo@latest account add

# Or use the deprecated alias (same wizard)
npx -y @bitfloo/mailoo@latest setup

# Or create a template config manually
npx -y @bitfloo/mailoo@latest config init
```

The setup wizard auto-detects server settings, tests connections, saves config, and outputs the MCP client config snippet.

### Test Connections

```bash
npx -y @bitfloo/mailoo@latest test            # all accounts
npx -y @bitfloo/mailoo@latest test personal   # specific account
```

`npx -y @bitfloo/mailoo@latest test` / `mailoo test` is a **live-account connection probe**, not Vitest. Unit and integration tests are `pnpm test` / `pnpm test:integration` (see [Contributing](#contributing)). OAuth2 accounts log in with an access token refreshed from the configured refresh token.

### Configure Your MCP Client

Run the guided installer for Claude Desktop, Cursor or Windsurf, or paste a snippet below for any client. Mailoo is published to the official MCP Registry as `io.github.Bitfloo/mailoo`.

```bash
npx -y @bitfloo/mailoo@latest install
```

The installer can register an `npx`, `pnpm dlx`, or global `mailoo` launch. A `mailoo` binary already on `PATH` can use `"command": "mailoo"` with `"args": ["stdio"]`.

<details>
<summary><strong>Claude Desktop</strong></summary>

Edit `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "mailoo": {
      "command": "npx",
      "args": ["-y", "@bitfloo/mailoo@latest", "stdio"]
    }
  }
}
```
</details>

<details>
<summary><strong>Claude Code</strong></summary>

Register the server with the `claude` CLI. The default scope is the current project only. Put `--scope user` before the server name to make it available in every project, or `--scope project` to write a shareable `.mcp.json`; anything after the `--` is passed to the server, not to `claude`:

```bash
claude mcp add mailoo -- npx -y @bitfloo/mailoo@latest stdio
# or, available in every project:
claude mcp add --scope user mailoo -- npx -y @bitfloo/mailoo@latest stdio
```
</details>

<details>
<summary><strong>VS Code (GitHub Copilot)</strong></summary>

Mailoo is not in the VS Code Extensions gallery. Point Copilot at the `npx` launch below.

**Workspace** (`.vscode/mcp.json`):

```json
{
  "servers": {
    "mailoo": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@bitfloo/mailoo@latest", "stdio"]
    }
  }
}
```

**User config** (`settings.json`, all workspaces):

Open the Command Palette → **Preferences: Open User Settings (JSON)** and add:

```json
{
  "mcp": {
    "servers": {
      "mailoo": {
        "type": "stdio",
        "command": "npx",
        "args": ["-y", "@bitfloo/mailoo@latest", "stdio"]
      }
    }
  }
}
```
</details>

<details>
<summary><strong>Cursor</strong></summary>

Edit `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "mailoo": {
      "command": "npx",
      "args": ["-y", "@bitfloo/mailoo@latest", "stdio"]
    }
  }
}
```
</details>

<details>
<summary><strong>Windsurf</strong></summary>

Edit `~/.codeium/windsurf/mcp_config.json`:

```json
{
  "mcpServers": {
    "mailoo": {
      "command": "npx",
      "args": ["-y", "@bitfloo/mailoo@latest", "stdio"]
    }
  }
}
```
</details>

<details>
<summary><strong>Zed</strong></summary>

Edit `~/.config/zed/settings.json`:

```json
{
  "context_servers": {
    "mailoo": {
      "command": {
        "path": "npx",
        "args": ["-y", "@bitfloo/mailoo@latest", "stdio"]
      }
    }
  }
}
```
</details>

<details>
<summary><strong>Mistral Vibe</strong></summary>

Add to `~/.vibe/config.toml`:

```toml
[[mcp_servers]]
name = "mailoo"
transport = "stdio"
command = "npx"
args = ["-y", "@bitfloo/mailoo@latest", "stdio"]
```

To pass credentials directly instead of using a config file, use the `env` field:

```toml
[[mcp_servers]]
name = "mailoo"
transport = "stdio"
command = "npx"
args = ["-y", "@bitfloo/mailoo@latest", "stdio"]
env = { MCP_EMAIL_ADDRESS = "you@example.com", MCP_EMAIL_PASSWORD = "your-app-password", MCP_EMAIL_IMAP_HOST = "imap.example.com", MCP_EMAIL_SMTP_HOST = "smtp.example.com" }
```

MCP tools are exposed as `mailoo_<tool_name>` (e.g. `mailoo_list_emails`). Restart Vibe after editing the config.

</details>

<details>
<summary><strong>Docker (any MCP client)</strong></summary>

Run the server in a container — mount your config directory read-only. The image is `ghcr.io/bitfloo/mailoo:0.3` (or build it with `docker build -t ghcr.io/bitfloo/mailoo .`):

```bash
docker run --rm -i \
  -v ~/.config/mailoo:/home/node/.config/mailoo:ro \
  ghcr.io/bitfloo/mailoo:0.3
```

For MCP client configuration (e.g. Claude Desktop):

Replace `/absolute/path/to/mailoo-config` below with the **full absolute path** to the host directory containing `config.toml`. MCP clients spawn Docker directly: they do not expand `~` or shell variables in JSON arguments. The shell example above relies on shell expansion. On Windows with Docker Desktop, use a shared Windows host path such as `C:/absolute/path/to/mailoo-config` in this argument; do not copy the Unix path or shell line continuations.

```json
{
  "mcpServers": {
    "mailoo": {
      "command": "docker",
      "args": [
        "run", "--rm", "-i",
        "-v", "/absolute/path/to/mailoo-config:/home/node/.config/mailoo:ro",
        "ghcr.io/bitfloo/mailoo:0.3"
      ]
    }
  }
}
```
</details>

<details>
<summary><strong>Single-account via environment variables (no config file needed)</strong></summary>

```json
{
  "mcpServers": {
    "mailoo": {
      "command": "npx",
      "args": ["-y", "@bitfloo/mailoo@latest", "stdio"],
      "env": {
        "MCP_EMAIL_ADDRESS": "you@example.com",
        "MCP_EMAIL_PASSWORD": "your-app-password",
        "MCP_EMAIL_IMAP_HOST": "imap.example.com",
        "MCP_EMAIL_SMTP_HOST": "smtp.example.com"
      }
    }
  }
}
```
</details>

### CLI Commands

```
npx -y @bitfloo/mailoo@latest [command]

Commands:
  stdio                     Run as MCP server over stdio (default)
  http [port] [host]        Streamable HTTP (default: port 8080 on 127.0.0.1 and ::1)
  account list              List all configured accounts
  account add               Add a new email account interactively
  account edit [name]       Edit an existing account
  account delete [name]     Remove an account
  setup                     Deprecated alias for 'account add'
  test                      Test connections for all or a specific account
  install                   Register mailoo with MCP clients interactively
  install status            Show registration status for detected clients
  install remove            Unregister mailoo from MCP clients
  config show               Show config (passwords masked)
  config edit               Edit global settings (rate limit, read-only)
  config path               Print config file path
  config init               Create template config
  scheduler check           Process pending scheduled emails
  scheduler list            Show all scheduled emails
  scheduler install         Install OS-level scheduler (launchd/crontab)
  scheduler uninstall       Remove OS-level scheduler
  scheduler status          Show scheduler installation status
  notify test               Send a test desktop notification
  notify status             Check platform notification support
  --version, -v             Print the package version
  help                      Show help
```

### HTTP

`http` listens on **127.0.0.1** and **::1** (port **8080** unless you pass another port). A non-loopback address or a non-loopback name in `MCP_EMAIL_HTTP_ALLOWED_HOSTS` requires `MCP_EMAIL_HTTP_TOKEN`. The MCP endpoint is `/mcp`; `GET /health` answers with the running version. Details, including `0.0.0.0` / `::` and the 8 MiB body limit: [docs/configuration.md](docs/configuration.md#http-transport).

```bash
npx -y @bitfloo/mailoo@latest http
MCP_EMAIL_HTTP_TOKEN='replace-with-a-long-random-secret' npx -y @bitfloo/mailoo@latest http 8080 192.0.2.10
```

Clients send `Authorization: Bearer <token>` when a token is configured.

### Configuration

Located at `$XDG_CONFIG_HOME/mailoo/config.toml` (default: `~/.config/mailoo/config.toml`).

```toml
[settings]
rate_limit = 10  # max emails per minute per account
read_only = false
toolset = "full"  # "full" | "core" | "minimal"
default_account = "personal"  # optional when only one account is configured
save_to_sent = true  # see docs/configuration.md — Gmail already files Sent

[[accounts]]
name = "personal"
email = "you@example.com"
full_name = "Your Name"
password = "your-app-password"

[accounts.imap]
host = "imap.example.com"
port = 993
tls = true
# disable_imap4rev2 = true  # Strato and similar SEARCH bugs
# sieve_host = "imap.example.com"
# sieve_port = 4190

[accounts.smtp]
host = "smtp.example.com"
port = 465
tls = true
starttls = false
verify_ssl = true

[accounts.smtp.pool]
enabled = true
max_connections = 1
max_messages = 100
```

An IMAP or SMTP block with `tls = false` and `starttls = false`, in the file or from `MCP_EMAIL_*`, loads only for `localhost`, an address in `127.0.0.0/8` written in full (such as `127.0.0.1`), or `::1`; any other host is refused at config load.

#### OAuth2 _(experimental)_

> **Note:** OAuth2 support is experimental and requires your own provider application and initial refresh token. The account wizard does not perform browser authorization. Follow the [authentication guide](docs/authentication.md#experimental-oauth) for app registration, consent, token exchange, and connection checks.

Token refresh requests give up after 15 seconds, so a provider that stops answering fails the connect with `OAuth2 token refresh timed out after 15s` instead of hanging it. Callers that need a fresh token at the same time share one refresh request. The IDLE watcher logs in with the same access tokens.

```toml
[[accounts]]
name = "work"
email = "you@example.com"
full_name = "Your Name"

[accounts.oauth2]
provider = "google"            # or "microsoft"
client_id = "your-client-id"
client_secret = "your-client-secret"
refresh_token = "your-refresh-token"

[accounts.imap]
host = "imap.example.com"
port = 993
tls = true

[accounts.smtp]
host = "smtp.example.com"
port = 465
tls = true

[accounts.smtp.pool]
enabled = true
max_connections = 1
max_messages = 100
```

#### Environment Variables

For single-account setups (overrides config file):

| Variable | Default | Description |
|----------|---------|-------------|
| `MCP_EMAIL_ADDRESS` | *required* | Email address |
| `MCP_EMAIL_PASSWORD` | *required* without OAuth2 | Password or app password. Not needed for an OAuth2 account (`MCP_EMAIL_OAUTH2_PROVIDER` set) |
| `MCP_EMAIL_OAUTH2_PROVIDER` | — | `google`, `microsoft` or `custom`, read exactly as set; any other value is refused. Unset or empty means no OAuth2. An account in the environment replaces the config file, so `custom` set here fails at the first token request. Configure a `custom` account entirely in the config file, with `token_url` and `auth_url` under `[accounts.oauth2]` |
| `MCP_EMAIL_OAUTH2_CLIENT_ID` | *required* with a provider | OAuth2 client id |
| `MCP_EMAIL_OAUTH2_CLIENT_SECRET` | *required* with a provider | OAuth2 client secret |
| `MCP_EMAIL_OAUTH2_REFRESH_TOKEN` | *required* with a provider | OAuth2 refresh token |
| `MCP_EMAIL_IMAP_HOST` | *required* | IMAP server hostname |
| `MCP_EMAIL_SMTP_HOST` | *required* | SMTP server hostname |
| `MCP_EMAIL_ACCOUNT_NAME` | `default` | Account name |
| `MCP_EMAIL_FULL_NAME` | — | Display name |
| `MCP_EMAIL_USERNAME` | *email* | Login username |
| `MCP_EMAIL_IMAP_PORT` | `993` | IMAP port |
| `MCP_EMAIL_IMAP_TLS` | `true` | IMAP TLS |
| `MCP_EMAIL_IMAP_STARTTLS` | `false` | IMAP STARTTLS |
| `MCP_EMAIL_IMAP_VERIFY_SSL` | `true` | Verify the IMAP certificate |
| `MCP_EMAIL_SMTP_PORT` | `465` | SMTP port |
| `MCP_EMAIL_SMTP_TLS` | `true` | SMTP TLS |
| `MCP_EMAIL_SMTP_STARTTLS` | `false` | SMTP STARTTLS |
| `MCP_EMAIL_SMTP_VERIFY_SSL` | `true` | Verify SSL certificates |
| `MCP_EMAIL_SMTP_POOL_ENABLED` | `true` | Enable SMTP transport pooling |
| `MCP_EMAIL_SMTP_POOL_MAX_CONNECTIONS` | `1` | Max pooled SMTP connections |
| `MCP_EMAIL_SMTP_POOL_MAX_MESSAGES` | `100` | Max messages per pooled connection |
| `MCP_EMAIL_RATE_LIMIT` | `10` | Max sends per minute |
| `MCP_EMAIL_READ_ONLY` | `false` | Disable all write tools, background watchers, and schedulers |
| `MCP_EMAIL_TOOLSET` | `full` | Toolset profile to expose (`full`, `core`, or `minimal`) |
| `MCP_EMAIL_DEFAULT_ACCOUNT` | — | Default account name or email when `account` is omitted |
| `MCP_EMAIL_WATCHER_ENABLED` | `false` | Start the IMAP IDLE watcher |
| `MCP_EMAIL_WATCHER_FOLDERS` | `INBOX` | Comma-separated folders to watch |
| `MCP_EMAIL_WATCHER_IDLE_TIMEOUT` | `1740` | Seconds before IDLE is restarted (60 to 1740) |
| `MCP_EMAIL_HOOK_ACCOUNTS` | all | Comma-separated account names. An empty value disables all arrival hooks. |
| `MCP_EMAIL_HOOK_ON_NEW_EMAIL` | `notify` | `triage`, `notify` or `none` |
| `MCP_EMAIL_HOOK_PRESET` | `priority-focus` | Triage [preset](#presets) |
| `MCP_EMAIL_HOOK_AUTO_LABEL` | `false` | Apply the labels triage suggests |
| `MCP_EMAIL_HOOK_AUTO_FLAG` | `false` | Flag the mail triage marks |
| `MCP_EMAIL_HOOK_BATCH_DELAY` | `5` | Seconds to batch new mail before hooks run (1 to 60) |
| `MCP_EMAIL_HOOK_CUSTOM_INSTRUCTIONS` | — | Text appended to the preset's prompt |
| `MCP_EMAIL_HOOK_AUTO_CALENDAR` | `false` | Add a calendar event for mail a static rule or triage handled |
| `MCP_EMAIL_HOOK_CALENDAR_NAME` | — | macOS calendar for those events; unset uses the first one |
| `MCP_EMAIL_HOOK_CALENDAR_ALARM_MINUTES` | `15` | Minutes before the event to alert (0 to 1440) |
| `MCP_EMAIL_HOOK_CALENDAR_CONFIRM` | `true` | Ask in a macOS dialog before adding the event |
| `MCP_EMAIL_ALERT_DESKTOP` | `false` | Desktop notifications |
| `MCP_EMAIL_ALERT_SOUND` | `false` | Sound with the notification for urgent mail |
| `MCP_EMAIL_ALERT_URGENCY_THRESHOLD` | `high` | Lowest priority that shows a desktop notification: `urgent`, `high`, `normal` or `low` |
| `MCP_EMAIL_ALERT_WEBHOOK_URL` | — | URL that receives alert POSTs |

Without the address, both hosts, and a password or a provider, the environment describes no account: Mailoo loads the config file instead, or fails with `No configuration found.` when there is none.

When Mailoo loads accounts from TOML, only `MCP_EMAIL_READ_ONLY`, `MCP_EMAIL_TOOLSET`, `MCP_EMAIL_DEFAULT_ACCOUNT` and `MCP_EMAIL_HOOK_ACCOUNTS` from this table override the file.

Sent copies, IMAP4rev2, Sieve host/port, and `read_only` env vars:
[docs/configuration.md](docs/configuration.md#extra-environment-variables).

### Email Scheduling

[Read-only mode](docs/configuration.md#settingsread_only) pauses scheduled delivery and leaves queued mail in place. To pause the daemon too, check the configuration and environment used by cron or launchd.

1. **MCP auto-check** — Mailoo checks the queue after the first client completes the MCP handshake, before the watcher connects, and every 60 seconds while the server runs. `mailoo http` keeps checking after the last client disconnects. With several `stdio` servers, only the one running the watcher and hooks checks the queue. If the previous check is still running, Mailoo skips the next one. Connected clients receive a warning for failed sends.
2. **CLI** — Run `npx -y @bitfloo/mailoo@latest scheduler check` manually or from cron. It uses the same account settings as the server, including OAuth2 and `save_to_sent`, and closes its IMAP/SMTP connections before it exits.
3. **OS-level daemon** — `mailoo scheduler install` sets up launchd (macOS) or crontab (Linux) to run every minute, independently of the MCP server. Install the package globally first. Installing the daemon through `npx` points it at a cached version that stops working when the cache is cleared.

> **To send scheduled mail while the MCP server is stopped, install the daemon or run the CLI check.**
> After sleep or shutdown, the next check picks up overdue mail.
> A failing send is attempted up to **3 times**. If delivery is uncertain after an interruption,
> check whether the message arrived before rescheduling it.

#### Setting up the daemon

```bash
# Install (macOS launchd / Linux crontab — runs every minute)
npm install -g @bitfloo/mailoo
mailoo scheduler install

# Check daemon installation and queue status
npx -y @bitfloo/mailoo@latest scheduler status

# View pending / sent / failed scheduled emails
npx -y @bitfloo/mailoo@latest scheduler list

# Trigger a manual check immediately
npx -y @bitfloo/mailoo@latest scheduler check

# Remove the daemon
npx -y @bitfloo/mailoo@latest scheduler uninstall
```

Mailoo stores the queue in `~/.local/state/mailoo/scheduled/`. A check claims one entry and keeps its lock fresh through SMTP delivery. When a worker dies before starting a pending send, another worker can claim it after the lock expires. A record still marked `sending` may already have reached the server. The next worker marks it `failed` with “Delivery unknown” and stops automatic retries. Check Sent and confirm delivery before rescheduling. A missing Sent copy alone cannot rule out delivery.

The scheduler sends the queued copy. After cancellation or delivery, it moves the matching IMAP draft to Trash only if the folder's UIDVALIDITY still matches the value returned when the draft was saved. Older queue entries and servers without APPENDUID can leave a draft behind. Check the queue before sending that draft manually.

Every attempt uses the same Message-ID, `<schedule id@account domain>`. Each entry tracks its attempts (at most 3) and the most recent SMTP error. A rate-limited entry stays pending without using an attempt. After SMTP acceptance, Mailoo reports queue update errors and tries to preserve either a sent record or a move into `sent/`. If both writes fail, the same interruption rule applies. `list_scheduled` reports attempts and the last error. `scheduler list` shows errors on failed entries.

If SMTP accepts the message for some recipients and refuses others, the scheduler marks it sent. Both `list_scheduled` and `scheduler list` show the refused addresses. Mailoo skips automatic retries to avoid duplicate deliveries.

### Real-time Watcher & AI Hooks

The IMAP IDLE watcher monitors configured mailboxes in real-time using persistent IDLE connections (separate from tool connections). Each folder stays in IDLE between fetches, IDLE resumes about a second after each fetch, and `idle_timeout` sets how often IDLE is restarted. With several `stdio` servers on one machine (one per MCP client window), only one of them runs the watcher, hooks and scheduler; see [configuration](docs/configuration.md#one-mailbox-writer-per-machine). When new emails arrive:

1. **Static rules** — Pattern-match on from/to/subject → apply labels, flag, or mark read instantly (no AI)
2. **System One** — When [enabled](#system-one-opt-in-typed-filing), classifies unmatched mail from the selected folders instead of using MCP sampling. Mailoo still checks the notification settings after each classification attempt.
3. **AI triage** — In `triage` mode, sends remaining messages to MCP sampling with the selected preset when the client supports it.
4. **Notify mode** — Handles unmatched mail when sampling is disabled or unavailable.

Configure in `config.toml`:

```toml
[settings.watcher]
enabled = true
folders = ["INBOX"]
idle_timeout = 1740     # 29 minutes (IMAP spec max is 30)

[settings.hooks]
# accounts = ["work"]  # Optional. Omit for all accounts or use [] to disable arrival hooks.
on_new_email = "triage" # "triage" | "notify" | "none"
preset = "inbox-zero"   # "inbox-zero" | "gtd" | "priority-focus" | "notification-only" | "custom"
auto_label = true       # apply AI-suggested labels
auto_flag = true        # flag urgent emails
batch_delay = 5         # seconds to batch before triage
auto_calendar = false   # add an event for mail a static rule or triage handled
calendar_name = ""      # macOS: empty uses the first calendar
calendar_alarm_minutes = 15  # 0 to 1440
calendar_confirm = true # macOS: ask in a dialog before adding

# User context — appended to preset's AI prompt
custom_instructions = """
I'm a software engineer. Emails from @example.com are always high priority.
Newsletters I read: TL;DR, Hacker Newsletter.
"""

# Static rules — run BEFORE AI, skip AI if matched
[[settings.hooks.rules]]
name = "GitHub Notifications"
match = { from = "*@example.com" }
actions = { labels = ["Dev"], mark_read = true }

[[settings.hooks.rules]]
name = "Newsletter Archive"
match = { from = "*@example.com|*@example.test" }
actions = { labels = ["Newsletter"] }

[[settings.hooks.rules]]
name = "VIP Contacts"
match = { from = "ceo@example.com|cto@example.test" }
actions = { flag = true, labels = ["VIP"] }
```

Batches run one at a time. At most 500 new emails wait for the next batch.
When the queue fills, the watcher resumes from the first deferred UID as space
opens. The cursor survives a reconnect within the running process. A fresh
start or a change of UIDVALIDITY starts at the current end of the folder.

Use `settings.hooks.accounts` to assign arrival automation to selected account names.
The process variable `MCP_EMAIL_HOOK_ACCOUNTS` overrides this list even with TOML accounts.
Excluded accounts skip rules, sampling, System One, alerts and calendar actions.
Explicit MCP calls are unaffected. Choose one automatic mail sorter per account
across applications to avoid competing moves.

#### Presets

| Preset | Focus | Suggested Labels |
|--------|-------|------------------|
| `inbox-zero` | Aggressive categorization + archiving | Newsletter, Notification, Updates, Finance, Social, Promo, Urgent, Action Needed, FYI |
| `gtd` | Getting Things Done contexts | @Action, @Waiting, @Reference, @Someday, @Delegated |
| `priority-focus` | Simple priority classification (default) | _(none — just priority + flag)_ |
| `notification-only` | No AI triage, just log | _(none)_ |
| `custom` | Your own prompt in `system_prompt`; `custom_instructions` is then ignored | User-defined |

#### Static Rules

Static rules use glob-style patterns (`*@example.com`) with `|` as OR separator (`*@example.com|*@example.test`). All conditions within a match are AND'd. A `to` pattern matches when any one recipient matches. An empty pattern counts as no condition, and a rule with no condition matches nothing. First matching rule wins.

Available actions: `labels` (string array), `flag` (boolean), `mark_read` (boolean), `move_to` (path of an existing folder), `add_to_calendar` (boolean, overrides `auto_calendar`), `alert` (boolean — shows the desktop notification below `urgency_threshold` too; needs `desktop = true` under `[settings.hooks.alerts]`).

When a rule requests both a calendar event and a move, Mailoo reads the event from the source folder first. Automatic calendar processing skips cancellations and replies to invitations. A Message-ID lets the same account recognize a processed invitation after it moves to another folder.

#### Alerts

Urgency-based multi-channel notification routing — grab attention for important emails even when you're not looking at the chat. All channels are **opt-in** and disabled by default.

| Priority | Desktop | Sound | MCP Log Level | Webhook |
|----------|---------|-------|---------------|---------|
| `urgent` | ✅ Banner | 🔊 Alert | `alert` | ✅ |
| `high` | ✅ Banner | 🔇 Silent | `warning` | ✅ |
| `normal` | ❌ | ❌ | `info` | ❌ |
| `low` | ❌ | ❌ | `debug` | ❌ |

The MCP log entry at the listed level names the account, folder, UID, labels
and rule. In alert entries, sender and subject appear only at `debug`: in a
separate entry, or for `low` in the single entry.

```toml
[settings.hooks.alerts]
desktop = true              # OS-level notifications (macOS/Linux/Windows)
sound = true                # play sound for urgent emails
urgency_threshold = "high"  # minimum priority to trigger desktop alert
webhook_url = "https://ntfy.sh/my-email-alerts"  # optional: Slack, Discord, ntfy.sh, etc.
webhook_events = ["urgent", "high"]
allow_private_webhooks = false  # default; true allows a LAN, VPN, or tailnet target
```

Details: [docs/configuration.md](docs/configuration.md#settingshooksalertsallow_private_webhooks).

**Supported platforms:** macOS (Notification Center via `osascript`), Linux (`notify-send`), Windows (PowerShell toast; `sound` has no effect there). Zero npm dependencies — uses native OS commands.

**Notification setup by platform:**

<details>
<summary>macOS</summary>

Desktop notifications use `osascript` (built-in). The terminal app running the MCP server needs notification permission:

1. Open **System Settings → Notifications & Focus**
2. Find your terminal app (Terminal, iTerm2, VS Code, Cursor, etc.)
3. Enable **Allow Notifications** and choose **Banners** or **Alerts**
4. Ensure **Focus** / Do Not Disturb is not blocking notifications

Use `check_notification_setup` to diagnose and `test_notification` to verify.
</details>

<details>
<summary>Linux</summary>

Requires `notify-send` from `libnotify`. For sound alerts, `paplay` is also needed:

```bash
# Ubuntu / Debian
sudo apt install libnotify-bin pulseaudio-utils

# Fedora
sudo dnf install libnotify pulseaudio-utils

# Arch
sudo pacman -S libnotify
```

Desktop notifications require a running display server (X11/Wayland) — they will not work in headless/SSH sessions.
</details>

<details>
<summary>Windows</summary>

Uses PowerShell toast notifications (built-in):

1. Open **Settings → System → Notifications**
2. Ensure **Notifications** is turned on
3. Set **Focus Assist** to allow notifications
4. If using Windows Terminal, ensure its notifications are enabled
</details>

**AI-configurable:** The AI can check, test, and configure notifications at runtime:
- `check_notification_setup` — diagnose platform support and show setup instructions
- `test_notification` — send a test notification to verify everything works
- `configure_alerts` — enable/disable desktop, sound, threshold, webhook (with optional persist to config file)

**Webhook payload:**
```json
{
  "event": "email.urgent",
  "account": "work",
  "uid": "4711",
  "messageId": "<q4-review@example.com>",
  "folder": "INBOX",
  "sender": { "name": "John CEO", "address": "ceo@example.com" },
  "subject": "Q4 Review Due Today",
  "hasAttachments": false,
  "priority": "urgent",
  "labels": ["VIP"],
  "rule": "VIP Contacts",
  "timestamp": "2026-02-18T11:30:00Z"
}
```

Static rules can force desktop notifications with `alert = true`, regardless of urgency threshold:
```toml
[[settings.hooks.rules]]
name = "VIP Contacts"
match = { from = "ceo@example.com" }
actions = { flag = true, alert = true, labels = ["VIP"] }
```

Features:
- **Auto-reconnect** — Retries a dropped or failed folder connection on the [reconnect backoff](docs/configuration.md#reconnect-backoff) schedule; mail delivered while the connection was down is reported after the reconnect, unless the server changed the folder's UIDVALIDITY; a folder that has not connected yet reports only mail that arrives after its first successful connect
- **Batching** — Groups arrivals within a configurable delay to reduce AI calls
- **Rate limiting** — Max 10 sampling calls per minute
- **Graceful degradation** — Falls back to notify mode if client doesn't support sampling

### System One (opt-in typed filing)

Optional TypeSafe System One classification on residue mail after static rules. **Off by default.** Both `settings.watcher.enabled` and `settings.system_one.enabled` must be on. Set `TYPESAFE_API_KEY` in the environment (never in TOML).

Only new mail in `source_folders` (default `INBOX`) that no static rule handled is classified. For each such message Mailoo sends one request to `api.typesafe.ai` (or `TYPESAFE_BASE_URL`). The request carries (`src/services/mail-arrival/state.ts`, `src/services/mail-arrival/questions.ts`):

| Data | Sent |
|---|---|
| Sender | Display name and address from `From` |
| Subject | The full subject |
| Links | URLs found in the subject, and in the body when `include_body = true` |
| Attachments | File name and MIME type of each attachment, not the file contents |
| Sender authentication | SPF, DKIM (result and signing domain), and DMARC results; the From, Reply-To, and Return-Path domains; whether a `List-Unsubscribe` header is present |
| Mailbox | The configured account name and the folder the message is in |
| Folder rules | For each `[[settings.system_one.folders]]` entry: `path`, `description`, and `false_criteria`, or the other folder paths when `false_criteria` is unset |
| Model | The `model` setting (default `jev-latest`) |
| Body | Only with `include_body = true`: plain text without the quoted reply chain, cut to `body_max_chars` (default 6000, maximum 24000) |

Not sent: To, Cc, and Bcc addresses, `Message-ID`, other raw headers, attachment contents, and the body while `include_body` is false.

While running, Mailoo remembers the last 5000 messages it classified.
A message that reaches two of your accounts is classified once in each.
A failed classification or header read leaves the message eligible for another attempt on the next notice.

#### Interrupted filing

Before System One flags or moves mail, it reserves the source UID in
`$XDG_STATE_HOME/mailoo/pending-filings/`. A missing UIDVALIDITY, a failed
reservation or an existing record blocks the writes. The audit log records
the outcome of each step. A partial filing is an error. A record is cleared
after success or when all requested steps were definitively refused.

After a crash or an uncertain result, the record holds further automatic
writes for that account, folder, UIDVALIDITY and UID across restarts using
the same state directory. A server may have copied the message before losing
the reply. Stop automatic filing, check both folders and the `mail_arrival`
audit entry, and complete only the missing action. Move the reviewed record
out of the directory before restarting. Moving a record does not replay mail.

`auto_move` and `auto_flag` are independent and default to false. Filing destinations come from `folders[].path` (validated against IMAP LIST), not a live listing of every mailbox.

```toml
[settings.system_one]
enabled = false
include_body = false
auto_move = false
auto_flag = false

[settings.system_one.thresholds]  # defaults
folder_fit_min = 0.85             # fit a folder needs before mail moves there
spam_high = 0.72                  # logs a warning from here
spam_uncertain_low = 0.4          # mail scored between these two is left alone
spam_uncertain_high = 0.6
injection_high = 0.75             # mail is left alone from here
importance_flag_min = 3           # importance score that flags mail
importance_min_confidence = 0.7   # confidence that score needs
is_critical_min = 0.85            # flags mail on its own

[[settings.system_one.folders]]
path = "Receipts"
description = "Invoices, receipts, and payment confirmations."
```

`on_new_email = "notify"` or `"triage"` both feed System One when it is on. `none` stays off. Mail that no static rule handled then goes to System One instead of MCP sampling, so `preset`, `auto_label`, `auto_calendar` and the `auto_flag` under `[settings.hooks]` do not apply to it.

## Capabilities & data flows

Outbound calls, child processes, files, and environment variables below are what `src/` does. Hook triage that uses MCP sampling stays inside the connected client; Mailoo does not dial a separate model host for that path.

### Network

| Destination | When | Code |
|---|---|---|
| Configured IMAP host and port | Reads, writes, IDLE | `src/connections/manager.ts`, `src/services/watcher.service.ts` |
| Configured SMTP host and port | Sends | `src/connections/manager.ts` |
| ManageSieve host (IMAP host if unset) port 4190 by default (`sieve_port` / `MCP_EMAIL_SIEVE_PORT`) | Filter scripts | `src/services/sieve.service.ts` |
| `https://oauth2.googleapis.com/token` | Google token refresh | `src/services/oauth.service.ts` |
| `https://login.microsoftonline.com/common/oauth2/v2.0/token` | Microsoft token refresh | `src/services/oauth.service.ts` |
| Custom `token_url` | Token refresh when `oauth2.provider` is `custom`. `auth_url` has to be set too, but Mailoo never calls it. Config validation requires `https` for both; plain `http` is accepted only for `localhost`, `127.0.0.0/8`, or `::1` (`src/config/schema.ts`) | `src/services/oauth.service.ts` |
| Configured webhook URL (`http` or `https` POST) | Alerts, after a DNS lookup of that host | `src/services/notifier.service.ts`, `src/safety/validation.ts` |
| `https://api.typesafe.ai` (or `TYPESAFE_BASE_URL`) | System One classification, only when that integration is on. Fields sent: [System One](#system-one-opt-in-typed-filing) | `src/services/mail-arrival/index.ts` |
| `MAILOO_INSTALL_COUNTER_URL` when `MAILOO_INSTALL_COUNTER` is on | One POST after the stdio or HTTP server starts. No request when either variable is unset. Fields: [Install count](#install-count) | `src/services/install-count.ts` |

`mailoo http` listens. The install count below is the only outbound call that mode adds, and it runs only when that count is on and a URL is set. Provider presets in `src/cli/providers.ts` fill the IMAP and SMTP hosts the wizard saves.

### Install count

The count is off. Nothing is sent at `npm install`, at `account add`, or when the server starts, until both of the following are set:

- `MAILOO_INSTALL_COUNTER` is `1`, `true`, `on`, or `yes` (any letter case, surrounding spaces ignored)
- `MAILOO_INSTALL_COUNTER_URL` is the collector URL

`0`, `false`, `no`, `off`, or an unset `MAILOO_INSTALL_COUNTER` keeps the count off. An opted-in server with a blank URL does not call out. There is no built-in collector address.

Bitfloo runs a collector at `https://mailoo.bitfloo.com/install`. It keeps one count per UTC day, Mailoo version, and Node.js major, stores no IP address, and shows the total on [mailoo.bitfloo.com](https://mailoo.bitfloo.com). To be counted there:

```sh
MAILOO_INSTALL_COUNTER=1 MAILOO_INSTALL_COUNTER_URL=https://mailoo.bitfloo.com/install npx -y @bitfloo/mailoo@latest
```

One `POST` runs after the `stdio` or `http` server has started. A later start does not send again. `account add`, `test`, the scheduler, and the other commands do not send. The count is skipped when `CI` is non-blank and not `0`, `false`, `no`, or `off` in any letter case, and when the process is a test run (`VITEST` non-blank, or `NODE_ENV=test`).

The body is a JSON object with exactly these fields:

| Field | Value |
|---|---|
| `product` | `mailoo` |
| `version` | the running package version |
| `event` | `install` |
| `node_major` | the Node.js major version, one integer |

Mailoo sets two request headers, `content-type: application/json` and `user-agent: mailoo`. Node's built-in `fetch` adds its generic ones: `host`, `connection: keep-alive`, `accept: */*`, `accept-language: *`, `sec-fetch-mode: cors`, `accept-encoding` (gzip and deflate, and br as well over https) and `content-length`. No cookie or authorization header is sent. The request does not follow redirects. `http` is refused except for `localhost`, `127.0.0.0/8`, or `::1`. Any other URL must be `https`. A URL with a username, a password, a query, or a fragment is refused.

The body never includes an email address, account name, password, token, mail-server hostname, message id, folder name, or anything taken from a message. It also never includes a machine id, an operating-system username, a home directory, a working directory, or an IP address.

Before the request, the server creates `$XDG_STATE_HOME/mailoo/install-count` (mode `0600`) containing the digit `1` and nothing else, and sends only if it created that file. The file stays whatever the collector answers, so a state directory sends at most one request: two servers that start at once send one between them, and a refused, failed, or timed-out request is not retried. A state directory that cannot be written sends nothing. Delete the file to allow this state directory to count again.

### Processes

| Program | When | Code |
|---|---|---|
| `osascript` | macOS notifications, calendar events, reminders | `src/services/notifier.service.ts`, `src/services/osascript.ts` (calendar and reminders) |
| `notify-send` | Linux desktop notifications | `src/services/notifier.service.ts` |
| `paplay` | Linux notification sound | `src/services/notifier.service.ts` |
| `powershell` | Windows balloon notifications | `src/services/notifier.service.ts` |
| `which` (Windows: `where`) | Checks that `osascript`, `afplay`, `notify-send`, `paplay`, or `powershell` exists. `afplay` is only probed; macOS sound goes through `osascript` | `src/services/notifier.service.ts` |
| `xdg-open` | Opens a temporary calendar file on Linux | `src/services/local-calendar.service.ts` |
| `launchctl` | Installs, removes or checks (`scheduler status`) the macOS scheduler agent | `src/cli/scheduler.ts`, `src/cli/scheduler-install.ts` |
| `crontab` | Installs, removes or checks (`scheduler status`) the Linux scheduler line | `src/cli/scheduler.ts`, `src/cli/scheduler-install.ts` |

### Files

Paths follow the XDG defaults in `src/config/xdg.ts` unless `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, or `XDG_STATE_HOME` is set.

| Path | What is written | Code |
|---|---|---|
| `$XDG_CONFIG_HOME/mailoo/config.toml` (mode `0600`) | Accounts and settings, including passwords and OAuth secrets | `src/config/loader.ts`; `configure_alerts` with `save` through `src/services/alerts-config.ts` |
| `$XDG_DATA_HOME/mailoo/audit.log` | Append-only audit lines. File and directory modes: [SECURITY.md](SECURITY.md#security-considerations) | `src/safety/audit.ts` |
| `$XDG_STATE_HOME/mailoo/pending-filings/` | [Interrupted filing](#interrupted-filing) records contain the account, source folder, UIDVALIDITY, UID, requested flag and optional destination. No message content. | `src/services/mail-arrival/pending.ts` |
| `$XDG_STATE_HOME/mailoo/` (mode `0700`) | The directory for the state files below. Whatever creates it (the writer lease, the scheduler, calendar state, the install count) gives it mode `0700`, and every `stdio` and `http` server start, read-only included, and each queue access from the scheduler CLI, sets an existing one to `0700` when group or others have access. A read-only start does not create it, except when the install count is switched on, which writes its marker there. Only this directory is changed: a parent that already existed keeps its mode, and a symlinked directory is left as it is | `src/utils/private-dir.ts`, `src/config/state-dir.ts` |
| `$XDG_STATE_HOME/mailoo/scheduled/` and `scheduled/sent/` | Scheduled-send JSON records (mode `0600`), replaced through a temp file and rename, in directories created owner-only. See [queue checks and platform limits](SECURITY.md#security-considerations) | `src/services/scheduler.service.ts` |
| `$XDG_DATA_HOME/mailoo/calendar-attachments/` (mode `0700`, files `0600`) | Attachment files saved for a calendar event. The directory is created, or an existing one set to `0700`, before a per-message folder is written. A per-message folder that is a symlink or belongs to another user is refused, and each file is written without following a symlink | `src/services/imap.service.ts` |
| `$XDG_STATE_HOME/mailoo/mailbox-writers.lock` (mode `0600`) | Which `stdio` server runs hooks, the watcher and the scheduler. The holder refreshes it and deletes it on shutdown; timings in [configuration](docs/configuration.md#one-mailbox-writer-per-machine) | `src/safety/writer-lease.ts` |
| `$XDG_STATE_HOME/mailoo/install-count` (mode `0600`) | The digit `1`, written before the install count request and kept whatever the answer. No identity. Absent until an opted-in server first tries to count | `src/services/install-count.ts` |
| `$XDG_STATE_HOME/mailoo/calendar-processed.json` (mode `0600`) and `.lock` | Which messages already had an automatic event added, found, or declined in the dialog, keyed by account, folder and UID. Mailoo records the subject, UIDVALIDITY when available and a second key for the Message-ID when present. Updates use a temporary file and rename. A failed or timed-out add is not recorded, so the email stays eligible. A damaged file stops automatic calendar processing, and makes `analyze_email_for_scheduling` report an error, instead of starting over | `src/utils/calendar-state.ts` |
| `savePath` under the working directory | `download_attachment` or `export_email` when that argument is set | `src/tools/attachments.tool.ts`, `src/tools/export.tool.ts` |
| OS temp directory, `mailoo-event-*.ics` | Linux calendar file passed to `xdg-open` | `src/services/local-calendar.service.ts` |
| `~/Library/LaunchAgents/com.bitfloo.mailoo.scheduler.plist` | macOS scheduler agent. Its stdout and stderr are `/tmp/mailoo-scheduler.log` | `src/cli/scheduler-install.ts`, `src/cli/scheduler.ts` |
| User crontab | One Mailoo line on Linux | `src/cli/scheduler-install.ts` |
| MCP client config (Claude, Cursor, Windsurf) | `mailoo install` merges the launch entry and replaces the file through a temp file and rename (mode `0600`). A file that is not a JSON object (for example JSON with comments) is left unchanged and the command stops | `src/cli/install-commands.ts`, `src/cli/client-config.ts` |

Templates under `$XDG_CONFIG_HOME/mailoo/templates/` are read, not written by the server. Each is a `.toml` file with `name`, `subject`, `body`, `variables` (string array) and an optional `description`. `{{variable}}` placeholders in the subject and body are replaced. A file that does not match is skipped.

### Environment

Single-account setup reads `MCP_EMAIL_*` (`src/config/loader.ts`). The HTTP listener reads `MCP_EMAIL_HTTP_HOST`, `MCP_EMAIL_HTTP_TOKEN`, and `MCP_EMAIL_HTTP_ALLOWED_HOSTS` (`src/safety/http-transport.ts`). The same names are the Smithery config keys and the `packages[].environmentVariables` list in `server.json`.

| Name | Role |
|---|---|
| `MCP_EMAIL_ADDRESS`, `MCP_EMAIL_PASSWORD`, `MCP_EMAIL_IMAP_HOST`, `MCP_EMAIL_SMTP_HOST` | Account. Password is required unless `MCP_EMAIL_OAUTH2_PROVIDER` is set |
| `MCP_EMAIL_ACCOUNT_NAME`, `MCP_EMAIL_FULL_NAME`, `MCP_EMAIL_USERNAME` | Identity |
| `MCP_EMAIL_IMAP_PORT`, `MCP_EMAIL_IMAP_TLS`, `MCP_EMAIL_IMAP_STARTTLS`, `MCP_EMAIL_IMAP_VERIFY_SSL`, `MCP_EMAIL_IMAP_DISABLE_IMAP4REV2`, `MCP_EMAIL_SIEVE_HOST`, `MCP_EMAIL_SIEVE_PORT` | IMAP and ManageSieve |
| `MCP_EMAIL_SMTP_PORT`, `MCP_EMAIL_SMTP_TLS`, `MCP_EMAIL_SMTP_STARTTLS`, `MCP_EMAIL_SMTP_VERIFY_SSL`, `MCP_EMAIL_SMTP_POOL_ENABLED`, `MCP_EMAIL_SMTP_POOL_MAX_CONNECTIONS`, `MCP_EMAIL_SMTP_POOL_MAX_MESSAGES` | SMTP |
| `MCP_EMAIL_OAUTH2_PROVIDER`, `MCP_EMAIL_OAUTH2_CLIENT_ID`, `MCP_EMAIL_OAUTH2_CLIENT_SECRET`, `MCP_EMAIL_OAUTH2_REFRESH_TOKEN` | OAuth2 |
| `MCP_EMAIL_RATE_LIMIT`, `MCP_EMAIL_READ_ONLY`, `MCP_EMAIL_TOOLSET`, `MCP_EMAIL_DEFAULT_ACCOUNT`, `MCP_EMAIL_SAVE_TO_SENT` | Settings |
| `MCP_EMAIL_WATCHER_ENABLED`, `MCP_EMAIL_WATCHER_FOLDERS`, `MCP_EMAIL_WATCHER_IDLE_TIMEOUT` | IDLE watcher |
| `MCP_EMAIL_HOOK_ACCOUNTS` | Comma-separated account names for arrival hooks. An empty value disables hooks for every account. |
| `MCP_EMAIL_HOOK_ON_NEW_EMAIL`, `MCP_EMAIL_HOOK_PRESET`, `MCP_EMAIL_HOOK_AUTO_LABEL`, `MCP_EMAIL_HOOK_AUTO_FLAG`, `MCP_EMAIL_HOOK_BATCH_DELAY`, `MCP_EMAIL_HOOK_CUSTOM_INSTRUCTIONS` | Hooks |
| `MCP_EMAIL_ALERT_DESKTOP`, `MCP_EMAIL_ALERT_SOUND`, `MCP_EMAIL_ALERT_URGENCY_THRESHOLD`, `MCP_EMAIL_ALERT_WEBHOOK_URL`, `MCP_EMAIL_ALERT_WEBHOOK_ALLOW_PRIVATE` | Alerts |
| `MCP_EMAIL_HOOK_AUTO_CALENDAR`, `MCP_EMAIL_HOOK_CALENDAR_NAME`, `MCP_EMAIL_HOOK_CALENDAR_ALARM_MINUTES`, `MCP_EMAIL_HOOK_CALENDAR_CONFIRM` | Automatic calendar |
| `MCP_EMAIL_SYSTEM_ONE_ENABLED` | System One switch. The API key is `TYPESAFE_API_KEY`, not a `MCP_EMAIL_*` variable |
| `TYPESAFE_API_KEY`, `TYPESAFE_BASE_URL` | System One credential and optional API root. The SDK reads `TYPESAFE_BASE_URL` |
| `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `APPDATA` | Override the directories above. `APPDATA` is the Windows Claude config directory used by `mailoo install` |
| `MCP_EMAIL_HTTP_HOST`, `MCP_EMAIL_HTTP_TOKEN`, `MCP_EMAIL_HTTP_ALLOWED_HOSTS` | HTTP listen policy |
| `MAILOO_INSTALL_COUNTER` | Install count switch. Unset is off. `1`, `true`, `on`, or `yes` opts in (any letter case, surrounding spaces ignored). `0`, `false`, `no`, or `off` forces it off. See [Install count](#install-count) |
| `MAILOO_INSTALL_COUNTER_URL` | Collector URL for that count. Unset means no request, even when the switch is on |

## API

### Tools (57)

#### Read (19)

| Tool | Description |
|------|-------------|
| `list_accounts` | List all configured email accounts |
| `list_mailboxes` | List folders with unread counts and special-use flags |
| `list_emails` | Paginated email listing with date, sender, subject, and flag filters |
| `get_email` | Read full email content with attachment metadata |
| `get_emails` | Fetch full content of multiple emails in a single call (max 20) |
| `get_email_status` | Get read/flag/label state of an email without fetching the body |
| `search_emails` | Search by keyword; `since`/`before` (aliases `start_date`/`end_date`) |
| `download_attachment` | Download an attachment (base64, or `savePath` to disk — not a read-only write) |
| `export_email` | Export one message as its raw RFC 822 `.eml` source (base64, or `savePath` to disk); flags unchanged |
| `find_email_folder` | Discover the real folder(s) an email resides in, with its email ID in each (resolves virtual folders) |
| `extract_contacts` | Extract unique contacts from recent email headers |
| `get_thread` | Reconstruct a conversation thread via References/In-Reply-To |
| `list_templates` | List available email templates |
| `get_email_stats` | Email analytics — volume, top senders, daily trends |
| `check_health` | Connection health, latency, quota, and IMAP capabilities |
| `get_email_security` | Read-only SPF/DKIM/DMARC and From/Reply-To/Return-Path domains |
| `sieve_status` | Whether ManageSieve is reachable (default port 4190) |
| `sieve_list_scripts` | List ManageSieve scripts |
| `sieve_get_script` | Download a ManageSieve script |

#### Write (12)

| Tool | Description |
|------|-------------|
| `send_email` | Send a new email (plain text or HTML, CC/BCC, attachments) |
| `reply_email` | Reply with proper threading (In-Reply-To, References) |
| `forward_email` | Forward with original content quoted |
| `save_draft` | Save a draft (RFC 2047 subjects; optional attachments) |
| `send_draft` | Send an existing draft and remove from Drafts |
| `apply_template` | Apply a template with variable substitution |
| `schedule_email` | Schedule an email for future delivery |
| `list_scheduled` | List scheduled emails by status |
| `cancel_scheduled` | Cancel a pending scheduled email |
| `sieve_put_script` | Create or replace a ManageSieve script (does not activate) |
| `sieve_delete_script` | Delete a ManageSieve script |
| `sieve_activate_script` | Activate a script (empty name deactivates all) |

#### Manage (7)

| Tool | Description |
|------|-------------|
| `move_email` | Move email between folders |
| `delete_email` | Move to Trash or permanently delete |
| `mark_email` | Mark as read/unread, flag/unflag |
| `bulk_action` | Batch operation on up to 100 emails |
| `create_mailbox` | Create a new mailbox folder |
| `rename_mailbox` | Rename an existing mailbox folder (not INBOX or a special-use folder) |
| `delete_mailbox` | Permanently delete a mailbox and contents (not INBOX or a special-use folder) |

#### Labels (5)

| Tool | Description |
|------|-------------|
| `list_labels` | Discover available labels (auto-detects provider strategy) |
| `add_label` | Add a label to an email (ProtonMail folders, Gmail X-GM-LABELS, or IMAP keywords) |
| `remove_label` | Remove a label from an email |
| `create_label` | Create a new label |
| `delete_label` | Delete a label (on Gmail, not INBOX or a special-use folder) |

> **Note:** On servers that store labels as IMAP keywords, a keyword must be an IMAP atom
> (RFC 9051): no spaces, control or non-ASCII characters, and none of `( ) { % * " \ ]`.
> Any other label is refused with an error before anything is sent, so `Receipts (2024)`
> fails (an older release accepted it). See [`add_label` / `remove_label`](docs/tools.md#add_label--remove_label)
> for removing an existing non-atom keyword.

#### Watcher & Alerts (6)

| Tool | Description |
|------|-------------|
| `get_watcher_status` | Show IMAP IDLE connections, folders being monitored, and last-seen UIDs |
| `list_presets` | List available AI triage presets with descriptions and suggested labels |
| `get_hooks_config` | Show current hooks configuration — preset, rules, and custom instructions |
| `configure_alerts` | Update alert/notification settings at runtime |
| `check_notification_setup` | Diagnose desktop notification support and provide setup instructions |
| `test_notification` | Send a test notification to verify OS permissions are configured |

#### Calendar & Reminders (8)

| Tool | Description |
|------|-------------|
| `extract_calendar` | Extract ICS/iCalendar events from an email |
| `analyze_email_for_scheduling` | Analyze an email to detect events and reminder-worthy content |
| `add_to_calendar` | Add an email event to the local calendar (macOS/Linux) |
| `create_reminder` | Create a reminder in macOS Reminders.app from an email |
| `list_calendars` | List all available local calendars |
| `list_events` | List local calendar events with optional title, date, and calendar filters |
| `list_reminders` | List Reminders.app items with optional title and list filters |
| `check_calendar_permissions` | Check whether the local calendar is accessible |

Parameter-level notes for the tools above: [docs/tools.md](docs/tools.md).

### Prompts (7)

A prompt is listed only when the toolset registers the tools it calls: `summarize_thread` needs `core` or `full`, and `summarize_meetings` needs `full`. Where a send, draft, or bulk tool is missing (`minimal`, `read_only`), the prompt leaves that step out.

| Prompt | Description |
|--------|-------------|
| `triage_inbox` | Categorize and prioritize unread emails with suggested actions |
| `summarize_thread` | Summarize an email conversation thread |
| `compose_reply` | Draft a context-aware reply to an email |
| `draft_from_context` | Compose a new email from provided context and instructions |
| `extract_action_items` | Extract actionable tasks from email threads |
| `summarize_meetings` | Summarize upcoming calendar events from emails |
| `cleanup_inbox` | Suggest emails to archive, delete, or unsubscribe from |

### Resources (6)

| Resource | URI | Description |
|----------|-----|-------------|
| Accounts | `email://accounts` | List of configured accounts |
| Mailboxes | `email://{account}/mailboxes` | Folder tree for an account |
| Unread | `email://{account}/unread` | Unread email summary |
| Templates | `email://templates/{name}` | One email template |
| Stats | `email://{account}/stats` | Email statistics snapshot |
| Scheduled | `email://scheduled` | Pending scheduled emails |

### Provider Auto-Detection

| Provider | Domains |
|----------|---------|
| Gmail | gmail.com, googlemail.com |
| Outlook / Hotmail | outlook.com, hotmail.com, live.com, outlook.de, outlook.co.uk |
| Yahoo Mail | yahoo.com, yahoo.co.uk, yahoo.de, ymail.com |
| iCloud | icloud.com, me.com, mac.com |
| Fastmail | fastmail.com, fastmail.fm |
| ProtonMail Bridge | proton.me, protonmail.com, protonmail.ch, pm.me |
| Zoho Mail | zoho.com, zohomail.com |
| GMX | gmx.com, gmx.de, gmx.net, gmx.at, gmx.ch |

The ProtonMail Bridge preset connects to `127.0.0.1` and saves `verify_ssl = false` for IMAP and SMTP. Every other preset keeps certificate checks on. When you change a host manually in `mailoo account edit`, verification is enabled for the new host before the connection test.

### Architecture

```
src/
├── main.ts                — Entry point and subcommand routing
├── server.ts              — MCP server factory
├── logging.ts             — MCP protocol logging bridge
├── cli/                   — Interactive CLI commands
│   ├── account-commands.ts — Account CRUD (list, add, edit, delete)
│   ├── setup.ts           — Legacy setup alias → account add
│   ├── test.ts            — Connection tester
│   ├── config-commands.ts — Config management (show, edit, path, init)
│   ├── install-commands.ts — MCP client registration (install, status, remove)
│   ├── notify.ts          — Desktop notification test and status
│   ├── providers.ts       — Provider auto-detection (IMAP/SMTP presets)
│   └── scheduler.ts       — Scheduler CLI
├── config/                — Configuration layer
│   ├── xdg.ts             — XDG Base Directory paths
│   ├── schema.ts          — Zod validation schemas
│   └── loader.ts          — Config loader (TOML + env vars)
├── connections/
│   ├── auth.ts            — IMAP/SMTP credentials (password or OAuth2)
│   ├── backoff.ts         — Reconnect delays with jitter after a failed connect
│   ├── manager.ts         — Lazy persistent IMAP/SMTP with OAuth2 (experimental)
│   └── probe.ts           — One-shot IMAP/SMTP login checks (setup wizard, mailoo test)
├── services/              — Business logic
│   ├── imap.service.ts    — IMAP operations
│   ├── label-strategy.ts  — Provider-aware label strategy (ProtonMail/Gmail/IMAP keywords)
│   ├── smtp.service.ts    — SMTP operations + optional \\Sent APPEND
│   ├── sieve.service.ts   — ManageSieve (RFC 5804)
│   ├── template.service.ts — Email template engine
│   ├── oauth.service.ts   — OAuth2 token management (experimental)
│   ├── mail-services.ts   — IMAP/SMTP services from the config, for the servers and the scheduler CLI
│   ├── calendar.service.ts — ICS/iCalendar parsing
│   ├── local-calendar.service.ts — Local calendar events (macOS Calendar, xdg-open on Linux)
│   ├── reminders.service.ts — macOS Reminders
│   ├── scheduler.service.ts — Email scheduling queue
│   ├── watcher.service.ts — IMAP IDLE real-time watcher with auto-reconnect
│   ├── mail-arrival/      — System One classification and filing
│   ├── hooks.service.ts   — AI triage via MCP sampling + static rules + auto-labeling/flagging
│   ├── notifier.service.ts — Multi-channel notification dispatcher (desktop/sound/webhook)
│   ├── install-count.ts   — Opt-in install count
│   ├── presets.ts         — Built-in hook presets (inbox-zero, gtd, priority-focus, etc.)
│   └── event-bus.ts       — Typed EventEmitter for internal email events
├── tools/                 — MCP tool definitions (57)
├── prompts/               — MCP prompt definitions (7)
├── resources/             — MCP resource definitions (6)
├── safety/                — Audit trail, rate limiter, stdio lifecycle, shutdown, writer lease
│   └── http-transport.ts  — Streamable HTTP listen policy
├── utils/                 — RFC 2047 compose, MIME body, auth headers
└── types/                 — Shared TypeScript types
```

## Maintainers

[Bitfloo](https://github.com/bitfloo)

## Contributing

PRs accepted against **`develop`** (GitHub default). `develop` is the release
line; releases are tagged `v*` from it. Please conform to the
[standard-readme](https://github.com/RichardLitt/standard-readme) specification
when editing this README. See [CONTRIBUTING.md](CONTRIBUTING.md).

```bash
# Development workflow
pnpm install
pnpm typecheck          # type check
pnpm check              # lint and format
pnpm ci:local           # lint, typecheck, unit; GreenMail if Docker is up
pnpm ci:release         # same checks; a working Docker runtime and GreenMail are required
pnpm test               # unit tests (Vitest; no mail server)
pnpm test:integration   # GreenMail IMAP/SMTP (needs Docker)
pnpm test:e2e           # packed release, production dependencies, stdio MCP, GreenMail
pnpm test:all           # unit plus GreenMail
pnpm build              # build
pnpm start              # run
```

`pnpm test:integration`, `pnpm test:e2e`, `pnpm test:all`, and `pnpm ci:release` need Docker. The packed release journey is also included in the integration suite. `pnpm ci:local` skips GreenMail when Docker is down; `pnpm ci:release` fails instead. Publishing to npm, the MCP Registry, and npm aliases requires the release verification job to pass; Docker publishing also requires the MCP Registry job to succeed. What GitHub runs on a pull request is listed in [CONTRIBUTING.md](CONTRIBUTING.md#commands). `mailoo test` / `npx -y @bitfloo/mailoo@latest test` is a live-account connection probe, not Vitest.

## Attribution & License

This is a public **LGPL-3.0-or-later fork** of [email-mcp](https://github.com/codefuturist/email-mcp) by
[codefuturist](https://github.com/codefuturist). It is **not** an official
codefuturist project. Original copyright remains with the original authors.
Mailoo branding, Bitfloo trademarks, and new code are Copyright (c) 2026 Bitfloo.

Licensed under [LGPL-3.0-or-later](LICENSE). The GNU GPL-3 text required by LGPL-3 is in [COPYING](COPYING).
Attribution is recorded in [NOTICE](NOTICE).
