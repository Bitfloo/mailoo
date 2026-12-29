import { delimitUntrusted } from '../safety/untrusted-content.js';
import type { Email, EmailAddress, EmailMeta } from '../types/index.js';
import type { BodyFormat } from '../utils/email-body.js';
import { applyBodyFormatWithDefaultCap } from '../utils/email-body.js';
import formatSize from '../utils/format-size.js';

export function formatAddress({ name, address }: EmailAddress): string {
  return name ? `${name} <${address}>` : address;
}

function attachmentNames(email: Email): string {
  return email.attachments.length > 0
    ? `📎 ${email.attachments.map((a) => a.filename).join(', ')}`
    : '';
}

export function formatEmailMeta(email: EmailMeta): string {
  const flags = [
    email.seen ? '' : '🔵',
    email.flagged ? '⭐' : '',
    email.answered ? '↩️' : '',
    email.hasAttachments ? '📎' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const from = formatAddress(email.from);
  const labelStr = email.labels.length > 0 ? `\n  🏷️ ${email.labels.join(', ')}` : '';

  // Callers fence the joined page once. A fence on every row repeats the markers.
  const preview = email.preview ? `\n  ${email.preview}` : '';
  return `[${email.id}] ${flags} ${email.subject}\n  From: ${from} | ${email.date}${labelStr}${preview}`;
}

/** Renders the current read/flag/label state as a concise status line. */
function formatEmailStatus(email: Pick<Email, 'seen' | 'flagged' | 'answered' | 'labels'>): string {
  const parts: string[] = [email.seen ? '✓ Read' : '🔵 Unread'];
  if (email.flagged) parts.push('⭐ Flagged');
  if (email.answered) parts.push('↩️ Replied');
  const labelStr = email.labels.length > 0 ? ` · 🏷️ ${email.labels.join(', ')}` : '';
  return `${parts.join(' · ')}${labelStr}`;
}

export function renderEmail(email: Email, format: BodyFormat, maxLength?: number): string {
  const parts: string[] = [
    `📧 ${email.subject}`,
    `Status: ${formatEmailStatus(email)}`,
    `From:   ${formatAddress(email.from)}`,
    `To:     ${email.to.map(formatAddress).join(', ')}`,
  ];

  if (email.cc?.length) {
    parts.push(`CC:     ${email.cc.map((a) => a.address).join(', ')}`);
  }
  // reply_email answers this address, not From, and the sender chose it.
  if (email.replyTo) {
    parts.push(`Reply-To: ${email.replyTo.map((a) => a.address).join(', ')}`);
  }

  parts.push(`Date:   ${email.date}`);
  parts.push(`ID:     ${email.messageId}`);

  if (email.inReplyTo) {
    parts.push(`Reply:  ${email.inReplyTo}`);
  }

  if (email.attachments.length > 0) {
    parts.push(
      `📎 Attachments: ${email.attachments.map((a) => `${a.filename} (${a.mimeType}, ${a.sizeIsEstimate ? '~' : ''}${formatSize(a.size)})`).join(', ')}`,
    );
  }

  parts.push('', '--- Body ---', '');
  parts.push(applyBodyFormatWithDefaultCap(email.bodyText, email.bodyHtml, format, maxLength));

  return delimitUntrusted(parts.join('\n'));
}

export function renderBatchEmail(
  email: Email,
  emailId: string,
  format: BodyFormat,
  maxLength?: number,
): string {
  const body = applyBodyFormatWithDefaultCap(email.bodyText, email.bodyHtml, format, maxLength);
  return delimitUntrusted(
    [
      `━━━ [${emailId}] ${email.subject}`,
      `Status: ${formatEmailStatus(email)}`,
      `From:   ${formatAddress(email.from)}`,
      email.replyTo ? `Reply-To: ${email.replyTo.map((a) => a.address).join(', ')}` : '',
      `Date:   ${email.date}`,
      attachmentNames(email),
      body,
    ]
      .filter((line) => line !== '')
      .join('\n'),
  );
}

export function renderThreadMessage(
  email: Email,
  {
    format,
    maxLength,
    headersOnly,
  }: { format: BodyFormat; maxLength?: number; headersOnly: boolean },
): string {
  const messageLines = [
    `From: ${formatAddress(email.from)}`,
    `To: ${email.to.map((a) => a.address).join(', ')}`,
    `Date: ${email.date}`,
    `Subject: ${email.subject}`,
  ];
  const files = attachmentNames(email);
  if (files) messageLines.push(files);
  if (headersOnly) {
    messageLines.push('(body omitted — use get_email to read this message)');
  } else {
    messageLines.push(
      '',
      applyBodyFormatWithDefaultCap(email.bodyText, email.bodyHtml, format, maxLength),
    );
  }
  return delimitUntrusted(messageLines.join('\n'));
}
