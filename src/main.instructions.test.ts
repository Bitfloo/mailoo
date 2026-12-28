/**
 * Each transport builds its own McpServer, so each has to hand over the
 * read-only setting. One that forgets it tells the model it can send.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { SPAWN_TEST_MS, startMailoo, withinMs } from './test-support/install-count-child.js';

const READ_ONLY_CONFIG = `
[settings]
read_only = true

[[accounts]]
name = "test"
email = "test@example.com"
password = "secret"

[accounts.imap]
host = "imap.example.com"

[accounts.smtp]
host = "smtp.example.com"
`;

/** Not an allowed endpoint, so the install count is refused before it connects anywhere. */
const NO_COUNT_URL = 'ftp://collector.invalid/install';

const CLIENT_INFO = { name: 'instructions-test', version: '0.0.0' };

// Bounds a hang only: a cold tsx start is slow when the unit suites run in parallel.
const START_WAIT_MS = 30_000;

async function overStdio(): Promise<string | undefined> {
  const { child } = await startMailoo(['stdio'], NO_COUNT_URL, READ_ONLY_CONFIG);
  const answer = new Promise<string>((resolve, reject) => {
    let seen = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      seen += chunk.toString('utf8');
      const line = seen.split('\n').find((l) => l.includes('"id":1') && l.endsWith('}'));
      if (line) resolve(line);
    });
    child.once('exit', () => reject(new Error('the server exited before it answered')));
  });
  child.stdin?.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: CLIENT_INFO },
    })}\n`,
  );
  const line = await withinMs(answer, START_WAIT_MS, 'the initialize answer');
  return (JSON.parse(line) as { result: { instructions?: string } }).result.instructions;
}

async function freeLoopbackPort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>((resolve) => {
    probe.listen(0, '127.0.0.1', resolve);
  });
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => {
    probe.close(resolve);
  });
  return port;
}

async function overHttp(): Promise<string | undefined> {
  const port = await freeLoopbackPort();
  const { child, output } = await startMailoo(
    ['http', String(port), '127.0.0.1'],
    NO_COUNT_URL,
    READ_ONLY_CONFIG,
  );
  const listening = new Promise<void>((resolve, reject) => {
    const check = () => {
      if (output().includes('listening on')) resolve();
    };
    child.stderr?.on('data', check);
    child.once('exit', () => reject(new Error('the server exited before it listened')));
  });
  await withinMs(listening, START_WAIT_MS, 'the HTTP listener');
  const client = new Client(CLIENT_INFO);
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  try {
    return client.getInstructions();
  } finally {
    await client.close();
  }
}

describe('server instructions at the entry', () => {
  it.each([
    ['stdio', overStdio],
    ['http', overHttp],
  ] as const)(
    'should tell a %s client the server is read-only when read_only is set',
    async (_transport, readInstructions) => {
      expect(await readInstructions()).toContain('This server is read-only');
    },
    SPAWN_TEST_MS,
  );
});
