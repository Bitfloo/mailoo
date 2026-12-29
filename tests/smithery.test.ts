import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

import { parse } from 'yaml';

const manifest = readFileSync(new URL('../smithery.yaml', import.meta.url), 'utf8');
const { startCommand } = parse(manifest) as {
  startCommand: { commandFunction: string };
};

function launchEnv(options: Record<string, string | undefined>): Record<string, string> {
  const config = {
    MCP_EMAIL_ADDRESS: 'user@example.test',
    MCP_EMAIL_IMAP_HOST: 'imap.example.test',
    MCP_EMAIL_SMTP_HOST: 'smtp.example.test',
    ...options,
  };
  const command = `(${startCommand.commandFunction})(config)`;
  return runInNewContext(`${command}.env`, { config }) as Record<string, string>;
}

describe('Smithery commandFunction', () => {
  it('should preserve an empty account list to disable arrival hooks', () => {
    const env = launchEnv({ MCP_EMAIL_HOOK_ACCOUNTS: '' });
    expect(env.MCP_EMAIL_HOOK_ACCOUNTS).toBe('');
  });

  it('should leave hook accounts unset when omitted', () => {
    expect(launchEnv({})).not.toHaveProperty('MCP_EMAIL_HOOK_ACCOUNTS');
  });

  it('should forward named hook accounts unchanged', () => {
    const env = launchEnv({ MCP_EMAIL_HOOK_ACCOUNTS: 'work, shared' });
    expect(env.MCP_EMAIL_HOOK_ACCOUNTS).toBe('work, shared');
  });

  it.each([
    ['MCP_EMAIL_HOOK_ACCOUNTS', undefined],
    ['MCP_EMAIL_HOOK_PRESET', ''],
    ['OTHER_MCP_EMAIL_HOOK_ACCOUNTS', 'value'],
  ] as const)('should exclude %s with value %j', (key, value) => {
    expect(launchEnv({ [key]: value })).not.toHaveProperty(key);
  });
});
