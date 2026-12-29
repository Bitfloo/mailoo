import type { EmailAddress } from '../types/index.js';

export function parseAddress(addr: { name?: string; address?: string } | undefined): EmailAddress {
  return {
    name: addr?.name ?? undefined,
    address: addr?.address ?? 'unknown',
  };
}

export function parseAddresses(
  addrs: { name?: string; address?: string }[] | undefined,
): EmailAddress[] {
  if (!addrs) return [];
  // ImapFlow gives a group name an empty address. Only its members are recipients.
  return addrs.filter((a) => a.address).map(parseAddress);
}
