# Security Policy

## Supported Versions

| Version | Supported |
|---------|-----------|
| 0.x.x   | ✅ Latest  |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Instead, please report them via [GitHub Security Advisories](https://github.com/bitfloo/mailoo/security/advisories/new).

You should receive a response within 48 hours. If the issue is confirmed, a fix will be released as soon as possible.

## Security Considerations

Mailoo handles email credentials and message content. What the code does:

- **Interrupted filing** — System One creates [pending records](README.md#interrupted-filing) with mode `0600` in a private directory. Protect this directory when moving state between machines. Deleting a record before checking the mailbox can allow an uncertain move to run twice.

- **Credentials** — Passwords, OAuth client secrets, and refresh tokens are stored in the local TOML config written by `src/config/loader.ts` (writes land as mode `0600`) or read from `MCP_EMAIL_*` environment variables. Mailoo does not run a separate credential service. OAuth access tokens are cached in memory only (`src/services/oauth.service.ts`); a refresh does not write them back to the config file.
- **Audit logging** — Send, reply, forward, draft, folder, label, bulk, manage, sieve, template, schedule, and `configure_alerts` tools append a JSON line through `src/safety/audit.ts`, and so do `download_attachment` and `export_email` when they write a `savePath`, and `add_to_calendar` and `create_reminder`. Password, body, HTML, base64 content, and token or secret fields are redacted. Subjects and recipients are stored. A `configure_alerts` entry keeps only the origin of a webhook URL, and a `savePath` entry stores the requested and the written path. A calendar or reminder entry stores the dialog status: a cancelled dialog or a duplicate event is `ok`, a timeout or a missing display is `error`. Hook moves, flags and automatic calendar adds (`src/services/hooks.service.ts`), config saves from the CLI, and `get_email` with `markRead=true` (it sets `\Seen`; `src/tools/emails.tool.ts`) are not audit entries. System One records filing results (`src/services/mail-arrival/index.ts`). The scheduler logs SMTP attempts as `scheduled_send`, including refused recipients on a partial send (`src/services/scheduler.service.ts`). The default path is `$XDG_DATA_HOME/mailoo/audit.log`, which is `~/.local/share/mailoo/audit.log` when that variable is unset (`src/config/xdg.ts`). The log is mode `0600` in a `0700` directory; looser existing modes are tightened on the first write. A `mailoo` data directory that is a symlink is left alone: the directory it points to keeps its mode, and only the log file is made `0600`. A failed write prints one stderr line and does not turn a finished tool call into an error.
- **State directory** — `$XDG_STATE_HOME/mailoo/` holds the writer lease, scheduled mail, the install-count marker, and calendar state. Whatever creates it makes it mode `0700` (`src/utils/private-dir.ts`). Mailoo tightens an existing state directory to `0700` at `stdio` and `http` startup (including read-only mode) and before the scheduler CLI accesses the queue (`src/config/state-dir.ts`). A read-only start does not create it, except when the install count is switched on, which writes its marker there. A parent that already existed, such as `~/.local/state`, keeps its mode, and a symlinked state directory is left as it is. The scheduler checks both queue directories before reading or changing scheduled mail. It refuses symlinks, non-directories and, where a user ID is available, directories owned by another user. The scheduler skips linked queue records during listing and rejects them during delivery and cancellation. If the state directory permissions cannot be changed, Mailoo reports the error code on stderr and continues.
- **Lock files** — The writer lease, scheduler and calendar use mode `0600`. [Renewal](src/utils/file-claim.ts) checks the holder's token, restricts a lock left readable by an older version and updates its timestamp through the same file handle. If another process has taken over, the old holder leaves the new lock alone.
- **Calendar attachments** — Mailoo restricts both `calendar-attachments` and the per-message folder to `0700`. It refuses symbolic links and directories owned by another user at either level. Before saving, it tries to restrict existing regular files in that folder to `0600`. New files use the same mode. Callers of [`saveEmailAttachments`](src/services/imap.service.ts) that supply their own destination must secure its parent first. Mailoo leaves that parent's existing permissions intact.
- **Windows** — Mailoo skips POSIX mode changes. Without a no-follow open flag, a path check cannot prevent a symlink substitution before a file is opened. Use Windows permissions to restrict access to the data and state directories.
- **Read-only mode** — `read_only = true` omits write tools (`src/tools/register.ts`). Hooks, the IMAP IDLE watcher, and the in-process scheduler do not start (`src/safety/write-side-effects.ts`). `get_email` ignores `markRead`. `download_attachment` and `export_email` reject `savePath`. See [read-only configuration](docs/configuration.md#settingsread_only) for the registered tools and how to pause delivery from cron or launchd.
- **HTTP transport** — The default listen addresses are `127.0.0.1` and `::1` (`src/safety/http-transport.ts`). Setting `MCP_EMAIL_HTTP_TOKEN` does not change that bind. A non-loopback address or a non-loopback name in `MCP_EMAIL_HTTP_ALLOWED_HOSTS` is refused unless the token is set. `0.0.0.0` and `::` also require `MCP_EMAIL_HTTP_ALLOWED_HOSTS`. `Host` and `Origin` are checked against the names the process is serving, and request bodies are size-capped. See [docs/configuration.md](docs/configuration.md#http-transport).
- **TLS** — `tls` is implicit TLS. `starttls` requires STARTTLS, and the connection fails if the server does not offer it. When both are false the protocols differ: SMTP never attempts STARTTLS, while IMAP still upgrades if the server offers STARTTLS and then checks the certificate according to `verify_ssl`. That asymmetry is in `src/connections/manager.ts` (the `verify_ssl` default is on). ManageSieve `AUTHENTICATE PLAIN` requires TLS and always checks the certificate (`src/services/sieve.service.ts`).
- **Paths** — `savePath` and outgoing attachment paths are confined in `src/safety/local-paths.ts`, `src/tools/attachments.tool.ts`, and `src/services/outgoing-attachments.ts`. The working directory must be specific: `/` and the broad roots named in `src/safety/local-paths.ts` are refused. Hidden path segments, `~/Library` (except Mobile Documents and CloudStorage), `~/AppData`, and `~/snap` are refused. `savePath` does not overwrite an existing file. A symlink that leaves the allowed directory is refused. See [docs/tools.md](docs/tools.md).
- **Data sent to a third party** — System One classification is off by default. When `settings.watcher.enabled` and `settings.system_one.enabled` are both on and `TYPESAFE_API_KEY` is set, each classified message is sent to `api.typesafe.ai` (or `TYPESAFE_BASE_URL`): sender name and address, subject, links, attachment names and MIME types, SPF/DKIM/DMARC results and domains, the account and folder name, and your folder descriptions. With `include_body = true` the body text is sent too, up to `body_max_chars`. The full list is in [README.md](README.md#system-one-opt-in-typed-filing) (`src/services/mail-arrival/state.ts`).
- **Install count** — Off unless `MAILOO_INSTALL_COUNTER` is `1`, `true`, `on`, or `yes` (any letter case, surrounding spaces ignored) and `MAILOO_INSTALL_COUNTER_URL` is set. The first start of the stdio or HTTP server on a state directory then POSTs `product`, `version`, `event` (`install`), and `node_major` (`src/services/install-count.ts`), once: a refused or failed request is not retried. The body has no mail, account, or machine identity, and the client does not add an IP address. `0`, `false`, `no`, or `off` forces it off. The count is skipped when `CI` is non-blank and not `0`, `false`, `no`, or `off` in any letter case, and in test runs. The full rules are in [README.md](README.md#install-count).
- **Rate limiting** — Sends use a token bucket, 10 per minute unless configured otherwise (`src/safety/rate-limiter.ts`).
- **Input validation** — Tool inputs are checked with Zod schemas before the service call.

## Dependency checks

`pnpm audit --prod` checks the server dependencies. `pnpm audit` also checks development tooling. [The lockfile tests](tests/dependency-floors.test.ts) guard against reintroducing versions affected by [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249) and [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4). ESLint 9 still uses the callable `minimatch` 3.x API, which predates both affected ranges.

The release workflow publishes the main package and its aliases with pnpm using [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/). Both jobs require provenance and use the Linux executable pinned by SHA-512 in [the image build lockfile](docker/pnpm-cli/package-lock.json). Run `npm audit` in `docker/pnpm-cli` to check this separate lockfile.

## Best Practices for Users

- Use app-specific passwords instead of your main account password
- Enable OAuth2 authentication where supported (Gmail, Outlook)
- Review the audit log at `~/.local/share/mailoo/audit.log`
- Use `read_only = true` in config if you only need read access
- Keep Mailoo updated to the latest version
