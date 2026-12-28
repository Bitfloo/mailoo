import { isLoopbackHost } from '../utils/loopback.js';
import { PROVIDERS } from './providers.js';

describe('provider presets', () => {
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
