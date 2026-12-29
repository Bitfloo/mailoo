import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';

export const VERSION = '9.9.9';
export const NODE_MAJOR = 24;
export const COLLECTOR = 'https://collector.example/install';

export function opted(over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    MAILOO_INSTALL_COUNTER: '1',
    MAILOO_INSTALL_COUNTER_URL: COLLECTOR,
    ...over,
  };
}

export async function installRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'mailoo-install-count-'));
  onTestFinished(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

export async function stateDir(): Promise<string> {
  return join(await installRoot(), 'state');
}
