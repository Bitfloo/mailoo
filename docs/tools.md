# MCP tools

The [README API tables](../README.md#api) are the index (names and
one-liners). This page documents parameters and behaviour for the Mailoo IMAP/SMTP tools. Config keys live in
[configuration.md](configuration.md).

Reporting security issues: [SECURITY.md](../SECURITY.md).

## `download_attachment`

Registered in the `core` and `full` toolsets, including under `read_only`.
Default response is base64,
capped at **5 MB**. When `read_only` is true, `savePath` is rejected and
no file is written. A 7bit, 8bit or binary attachment must fit once
base64-encoded: at most 3.75 MB inline and 37.5 MB with `savePath`.

`savePath` (optional) writes a new file under a **specific** working
directory and returns metadata only — no base64. Cap is **50 MB**.
A working directory of `/`, or a shared top-level directory such as
`/home`, `/Users`, `/tmp` and `/var` (and their real paths), is refused.
Hidden path segments, a file name that starts with `.`, and
application-data directories (`~/Library`
except iCloud Drive and CloudStorage, `~/AppData`, `~/snap`) are refused,
and Mailoo does not create directories for a refused path. Use base64,
or start the server in a dedicated folder. Absolute paths or `..` that
escape the working directory are rejected. `readOnlyHint` is **false**
on a writable server because this path writes disk, and **true** when
`read_only` is set. A directory `savePath` uses the attachment filename
(one path segment). An existing file is left unchanged.
A symlink is rejected.

Both caps compare the part size the server reports, not the file size.
Base64 carries 57 bytes in each 78-octet line, so that size runs about 37%
over the file, and the 5 MB cap holds a base64 file of about 3.65 MB. A
refusal of a base64 part names both sizes: the `~` estimate `get_email`
shows and the encoded one.

An attachment is chosen by `filename`. When two or more attachments in the
message carry that name, the call fails and the error lists their MIME
parts instead of returning the first one. The same refusal applies to
`send_email` attachments copied with `emailId` + `filename`.

`add_to_calendar` with `save_attachments`, and the mail-arrival hook that
adds events to the calendar, save the non-calendar attachments of the
message under `$XDG_DATA_HOME/mailoo/calendar-attachments/`, up to 25 MB
each, as the server reports the part size (see the base64 note above).
A part that cannot be downloaded or written is skipped. Each file keeps only
the last path segment of the attachment name, without leading dots, and
attachments that share a name are saved as `name.ext`, `name-2.ext`, and so on.

## `export_email`

Returns one message as its raw RFC 822 source (`.eml`, `message/rfc822`):
the octets the server sends for `BODY.PEEK[]`, headers and every MIME part
included. `get_email` with `format="full"` returns the decoded body, made
safe to render as HTML (see [HTML bodies](#html-bodies-get_email-get_emails-get_thread)),
not this source. Use `export_email` to archive a message that has no PDF,
such as a receipt sent only as the mail body.

Parameters: `account`, `id` (UID), `mailbox` (default `INBOX`), and
optional `savePath`. Size limits, `savePath` and `read_only` follow
`download_attachment`, with the same errors for a symlink, an existing
file, or a path outside the working directory. When `read_only` is true,
`savePath` is rejected and no file is written. A directory `savePath` names
the file `<YYYY-MM-DD>_<uid>.eml`
from the UTC date of the message's INTERNALDATE.

The mailbox is opened read-only (EXAMINE) and the source is fetched with
`BODY.PEEK[]`, so `\Seen` and every other flag stay as they were. A message
over the limit returns an error and nothing is written to disk. The size the
server reports (`RFC822.SIZE`) is checked before the source is fetched.

## HTML bodies (`get_email`, `get_emails`, `get_thread`)

An HTML part is converted (to text, or to sanitized HTML for `format="full"`)
from its first 2,097,152 characters only. A longer part ends with a note
that it was cut. Use `export_email` for the complete source.

`format="full"` returns a body that is safe to render as HTML, whichever part
it comes from:

- When the message has a text/plain part, that part is returned with `&`, `<`
  and `>` written as `&amp;`, `&lt;` and `&gt;`, so markup typed into it shows
  as text.
- Otherwise the HTML part is returned without `script`, `style`, `iframe`,
  `object`, `embed`, `svg`, `img`, `image`, `video`, `audio`, `form` and the
  other tags that run code or load a resource, without `on*` event handlers or
  `style` attributes, and without the following attributes (`src`, `srcset`,
  `lowsrc`, `dynsrc`, `background`, `poster`, `ping`, `action`, `formaction`,
  `xlink:href`, `data`, `codebase`, `imagesrcset`, `manifest`), regardless of
  their value. They can trigger a request when a message opens or send data
  when you click a link or submit a form. An `href` is kept only when its
  value, read the way a browser reads it (character references decoded
  once, leading spaces and control characters skipped, tabs and newlines
  removed), starts with `http:`, `https:` or `mailto:`.

A `maxLength` cap on an escaped plain part ends before an entity it would
split, so the body never ends in a partial `&amp;`, `&lt;` or `&gt;`. A cap on
an HTML part ends before a tag it would split.

The search for body, attachment and calendar parts goes at most 32 containers
deep. Parts nested deeper are ignored. The source fallback that can then fill
the body does so only when the message content-type is not multipart;
otherwise the body stays empty.

## Forwarded and embedded messages (`get_email`, `get_emails`, `get_thread`, previews)

A message whose text is only in a `message/rfc822` part, such as a forwarded
message sent inline, gets the text of the message inside it as its body and
its `list_emails` / `search_emails` preview. Messages inside messages are
read too, within the same nesting limit.

- The enclosing message's own text part always wins. The embedded message is
  read only when the enclosing one has no text/plain and no text/html part, and
  the first embedded message that has any text supplies both, so a body is
  never plain text from one message and HTML from another.
- A `message/rfc822` part with `Content-Disposition: attachment` (a message
  forwarded as an `.eml` file) stays an attachment. `get_email` lists it, as it
  lists any attachment, and its text is not put into the body or the preview.
- The text of an embedded message that has a single text part is read from the
  start of the embedded message, including its headers. Mailoo fetches up to
  64 KiB plus the text ceiling (64 KiB plus 4096 octets for a preview). The
  first blank line anywhere in that window ends the headers, even beyond the
  header allowance. The usual text limit applies to the body that follows.
  When no blank line is in the window, the text is left unread.
- Not read by the text walk: a message that is itself a single `message/rfc822`
  part, a `message/rfc822` whose body is another `message/rfc822`, and other
  `message/*` parts such as `message/global` or `message/delivery-status`. The
  source fallback that can then fill the body covers only a single-part outer
  message. A `message/rfc822` nested in a multipart message stays unread when
  the walk finds no text.

## Calendar and Reminders (macOS)

`list_calendars`, `list_events` and `list_reminders` return an error when
`osascript` fails or times out (`list_events` 90 s, `list_reminders` 15 s,
`list_calendars` 10 s). An empty result means the app reported no items.

`add_to_calendar` returns `duplicate` when an event with the same ICS UID,
or the same title starting within 5 minutes, already exists in any
calendar. If that check fails or times out (90 s), the event is not added
and the status is `no_display` with the reason.

## `list_emails` / `search_emails` dates

Both accept ISO 8601 `since` and `before`. Results use descending message date,
then descending UID, with undated messages last. The order is stable across
pages for a fixed set of matches. New arrivals, disappearing messages or flag
changes can change the set between requests. A missing FETCH row triggers a
partial-result warning.

`search_emails` also accepts `start_date` / `end_date` as aliases
(`since` / `before` win if both are set). `query` may be omitted for a
filter-only search. Invalid calendar dates fail before SEARCH. The size filters
compare strictly in units of 1,024 bytes. For a fractional threshold, the server
receives the lower whole byte for `larger_than` and the upper one for `smaller_than`.

## `list_emails` / `search_emails` previews

Each preview is read from the start of the message's text part
(`text/plain`, else `text/html`) and decoded from its transfer encoding
and charset. Text that starts several kilobytes into the part, such as an
HTML newsletter behind a long `<style>` block, gets no preview.

## A SEARCH answer that could not be read in full

imapflow holds at most 2^24 (16,777,216) UIDs from one SEARCH answer, and it
treats an ESEARCH `ALL` answer as cut when it lists more entries than the
mailbox `EXISTS` count. The list, search, contact and statistics searches run
with imapflow's `strict` option to notice; when the answer says it was shortened
or that entries were dropped (an unreadable number, a `*` in a UID set), Mailoo
keeps the UIDs the answer carried and flags the result: `list_emails` and
`search_emails` print a warning and their `total` is a floor for a partial match
set, `extract_contacts` says the scan is partial, and `get_email_stats` adds
`truncated: true` with the warning above its counts. The Message-ID header
lookups (`find_email_folder`, the thread search, label strategies) keep the
lenient call: one header cannot match more than the cap.

At the 2^24 cap the UIDs an answer keeps are the lowest ones, so the newest
messages are the ones missing: a list page is not the newest mail, and the
contact scan can miss recent senders. A narrower query or a smaller folder is the
way below the ceiling. Dropped entries lose messages at any mailbox size.

Any other problem with a SEARCH answer — an empty answer, an unrelated line that
did not parse, a malformed ESEARCH item, a `NO` or `BAD` rejection — falls back
to the best-effort list Mailoo has always returned; a rejection reads as no
match, as imapflow resolves it. Only a lost connection or another unexpected
failure fails the call.

## `bulk_action`

Every id must be a single UID (a positive integer up to 4294967295), the
same rule as the single-message tools; any other id rejects the whole call
before the server is contacted. `mailbox` and `destination` follow the
mailbox-name rules of the other tools (no control characters or wildcards).

Repeated UIDs count once. Before writing, Mailoo checks which UIDs are present.
A missing UID or an incomplete server UID mapping counts as a failure. The tool
returns counts and errors. A partial failure sets `isError` to `true` and
`structuredContent.ok` to `false`. The audit entry records the failure. Without a per-message mapping, a successful command
acknowledges the batch. Another client can still modify messages during the write.

Moves (including Trash) require native MOVE or selective removal via UIDPLUS.
Permanent deletion, draft removal and deletion of label copies require selective
removal. Mailoo refuses the operation if it could expunge unrelated messages.

## `add_label` / `remove_label`

On servers that store labels as IMAP keywords, a keyword must be an IMAP
atom (RFC 9051): no spaces, control or non-ASCII characters, and none of
`( ) { % * " \ ]`. Both tools refuse any other label with an error before
anything is sent to the server, so a label such as `Receipts (2024)` fails
(an older release accepted it). A non-atom keyword that is already on a
message, set by another client or an older release, can no longer be
removed through Mailoo; clean it up in another mail client. Servers with a
label extension (for example Gmail labels) are not affected. On keyword
servers a system flag (a name that starts with `\`) is refused as before:
use `mark_email`.

## `delete_mailbox` / `rename_mailbox` / `delete_label`

`delete_mailbox` and `rename_mailbox` refuse INBOX (any letter case) and
every special-use folder: `\Trash`, `\Sent`, `\Drafts`, `\Junk`,
`\Archive`, `\All`, `\Flagged` and `\Important`, whether the server
announces the role (RFC 6154, and RFC 8457 for \Important) or, for most
roles, imapflow infers it from a well-known folder name. The server and
other mail clients file into these folders.
On Gmail a label is a folder, so `delete_label` applies the same refusal
(`INBOX`, `[Gmail]/Trash`, `[Gmail]/Sent Mail`, …).

## Calls on one account wait for each other

Tool calls share one IMAP connection per account (the mail watcher has its
own), and that connection runs one command at a time, so tool calls on the
same account queue. A call that opens a mailbox waits at most 60 seconds for
another call's mailbox lock, then fails with `Mailbox "<name>" stayed busy
for 60 s: an earlier operation on this account has not finished. Try again
later.` The earlier operation is not cancelled; retry the call once it has
finished.

## `get_email_security`

Read-only. Returns SPF/DKIM/DMARC from `Authentication-Results` (and
DKIM-Signature `d=` when Auth-Results has no DKIM), plus From /
Reply-To / Return-Path domains. Flags whether `List-Unsubscribe` /
`List-Unsubscribe-Post` headers exist; it does **not** return
unsubscribe or tracking URLs, and it does not change IMAP flags.

## ManageSieve

Requires a reachable ManageSieve endpoint ([configuration.md](configuration.md#managesieve)).
PLAIN auth needs TLS (implicit or STARTTLS).

Script uploads and each downloaded literal are limited to **1,048,576 bytes (1 MiB)**.
A complete server response is limited to **1,114,112 bytes (1 MiB + 64 KiB)** across
all lines and literals, including bytes already buffered. The extra 64 KiB allows
protocol framing, capability and status lines around a maximum-size script; the
same total limit bounds script lists and greetings. Invalid or oversized literal
lengths are refused before waiting for their payload.

Each server response and the TLS handshake has an absolute **30-second** deadline,
even while the peer keeps sending data. The initial TCP connect has an **8-second**
deadline. Exceeding a size or time limit closes the connection and reports an error;
`sieve_status` instead reports unavailability with a warning.

| Tool | Mode | RFC 5804 |
|------|------|----------|
| `sieve_status` | read | capability / availability |
| `sieve_list_scripts` | read | LISTSCRIPTS |
| `sieve_get_script` | read | GETSCRIPT |
| `sieve_put_script` | write | PUTSCRIPT (does not activate) |
| `sieve_delete_script` | write | DELETESCRIPT (deactivate first) |
| `sieve_activate_script` | write | SETACTIVE (empty name deactivates all) |

Write tools are omitted when `read_only` is true.

## Who a send reaches

`reply_email` answers the message's `Reply-To` when it has one, and `From`
otherwise. The sender can set `Reply-To` to a different address.
`get_email` and `get_emails` show it when it differs from `From`, and the
result of `reply_email` lists the addresses the reply went to. `replyAll` adds
the original `To` and `Cc`, each address once, without the account's own.

Each recipient must be a single mailbox. If a reply or draft would send to a
malformed address or a list in one entry, Mailoo stops before SMTP. The error
identifies the outgoing field and position without exposing the address.
The draft stays in place for correction.

A server can refuse some recipients and take the mail for the others. The send
then counts as sent, and the result and the audit entry name the refused
addresses. Retry only the refused addresses to avoid mailing the others twice.

`save_draft` keeps `bcc` in the stored draft, and `send_draft` sends to it. The
delivered mail does not show it.

## Attachments on send and drafts

`send_email` and `forward_email` `attachments[]`: each item needs **`path`**, **`base64`**,
or **`emailId` + `filename`** (copy from an existing message; `mailbox`
defaults to INBOX). Optional `contentType`. When two attachments of the
message share the copied `filename`, the item is refused; see
[`download_attachment`](#download_attachment).

`path` must be a regular file under the process working directory or
the user's home directory. A path segment that starts with `.` is
refused, as are system locations (`/etc`, `/proc`, `/sys`, `/dev`, `/boot`),
`http:` / `https:` / `file:` / `data:` URLs, and a symlink whose target
leaves the allowed directories. A working directory of `/`, or a shared
top-level directory such as `/home`, `/Users`, `/tmp` and `/var` (and their
real paths), is refused. Application-data trees
under the home directory (`~/Library`, `~/AppData`, `~/snap`) are
refused, except `~/Library/Mobile Documents` (iCloud Drive) and
`~/Library/CloudStorage`.
Each attachment, and the attachments on one message together, must be
at most **50 MB**. The service reads the bytes itself.

`save_draft` accepts `path` or `base64` with the same rules. Drafts and
Sent APPENDs go through nodemailer MailComposer so **non-ASCII subjects
are RFC 2047 encoded**.

`save_draft` uses the server's `\\Drafts` folder when advertised. Otherwise
it uses `Drafts`, creating that folder if it is missing. A refused creation
is reported unless a fresh listing confirms another writer created it.

`send_draft` sends every file in the draft, including inline images and
files saved by another client. The combined size limit above also applies to
these files. If Mailoo cannot read the complete text or any attachment, it
leaves the draft in place and sends nothing.

`send_draft` tries to remove the draft after SMTP acceptance. A change of
UIDVALIDITY in the drafts folder prevents deletion because the UID could now
refer to another message. If cleanup fails, the result still reports the send.
Check Drafts before removing the original. Resending could create a duplicate.

## `schedule_email`

`send_at` must include a UTC offset or `Z` and be in the future, within 366 days.
Each message can have up to 50 recipients across `to`, `cc` and `bcc` and a body
of up to 5,000,000 characters. The queue holds up to 100 messages across
`pending` and `sending`. Failed messages do not use a slot.
