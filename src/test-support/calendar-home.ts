import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Run before config/xdg loads so calendar state and attachments never land under HOME.
export default async function pinCalendarHome() {
  const root = await mkdtemp(join(tmpdir(), 'mailoo-hooks-'));
  const stateHome = join(root, 'state');
  vi.stubEnv('XDG_STATE_HOME', stateHome);
  vi.stubEnv('XDG_DATA_HOME', join(root, 'data'));
  afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });
  return { stateHome };
}
