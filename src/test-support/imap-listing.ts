import type ImapService from '../services/imap.service.js';

/** A row of the ENVELOPE FETCH; a message without a Date header has no envelope date. */
export function listedMessage(uid: number, date?: string, fields: object = {}) {
  return {
    uid,
    envelope: {
      ...(date ? { date: new Date(date) } : {}),
      subject: `Message ${uid}`,
      from: [],
      to: [],
    },
    flags: new Set<string>(),
    ...fields,
  };
}

interface ListOptions {
  page?: number;
  pageSize?: number;
  since?: string;
  before?: string;
  hasAttachment?: boolean;
}

export type Lister = (
  svc: ImapService,
  options: ListOptions,
) => ReturnType<ImapService['listEmails']>;

/** listEmails and searchEmails share the paging, the date order and the attachment filter. */
export const listers: [string, Lister][] = [
  ['listEmails', async (svc, options) => svc.listEmails('test', options)],
  ['searchEmails', async (svc, options) => svc.searchEmails('test', 'Message', options)],
];
