import { readFile } from 'node:fs/promises';
import { isLoopbackHost } from '../utils/loopback.js';
import { PROVIDERS } from './providers.js';

describe('provider presets', () => {
  it('should list the detected domains of each provider in the README', async () => {
    const readme = await readFile(new URL('../../README.md', import.meta.url), 'utf8');
    const table = readme.split('### Provider Auto-Detection')[1].split('\n\n')[1];
    const rows = table.split('\n').slice(2);
    expect(rows.sort()).toEqual(
      PROVIDERS.map(({ name, domains }) => `| ${name} | ${domains.join(', ')} |`).sort(),
    );
  });

  // The wizard saves a preset's verifySsl. Off for a remote host, it would send the login to
  // whoever answers there.
  it('should turn certificate checks off only for a loopback host', () => {
    const unchecked = PROVIDERS.flatMap(({ name, imap, smtp }) =>
      [imap, smtp]
        .filter(({ host, verifySsl }) => !verifySsl && !isLoopbackHost(host))
        .map(({ host }) => `${name}: ${host}`),
    );

    expect(unchecked).toEqual([]);
  });
});
