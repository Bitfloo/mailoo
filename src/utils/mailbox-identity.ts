// IMAP treats INBOX case-insensitively. Other folders may differ only by case.
export function mailboxIdentity(mailbox: string): string {
  return mailbox.toUpperCase() === 'INBOX' ? 'INBOX' : mailbox;
}

export function messageUidKey(
  account: string,
  mailbox: string,
  uidValidity: string | undefined,
  uid: string,
): string {
  return JSON.stringify([account, mailboxIdentity(mailbox), uidValidity, uid]);
}
