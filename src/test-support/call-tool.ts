import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

interface ToolResponse {
  isError?: boolean;
  content: { type: string; text?: string }[];
  structuredContent?: { ok: boolean; summary: string; dryRun?: boolean };
}

export default async function callTool(
  server: McpServer,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  const client = new Client({ name: 'mailoo-tool-test', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  try {
    return (await client.callTool({ name, arguments: args })) as unknown as ToolResponse;
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}
