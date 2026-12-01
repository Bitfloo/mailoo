import type { AddressInfo } from 'node:net';
import net from 'node:net';

import { ImapFlow } from 'imapflow';

import { SAVE_PATH_MAX_BYTES } from '../tools/attachments.tool.js';
import type { AccountConfig } from '../types/index.js';
import { buildImapFlowOptions, IMAP_MAX_LITERAL_BYTES } from './manager.js';

// The attachments tool, imported for its savePath cap, loads the audit log.
const { auditHome } = await vi.hoisted(async () => {
  const { pinAuditHome } = await import('../test-support/audit-home.js');
  return { auditHome: await pinAuditHome() };
});

afterAll(async () => {
  await auditHome.restore();
});

/**
 * Speaks just enough IMAP for imapflow to log in, select INBOX and send one UID FETCH, which it
 * answers with a BODY[TEXT] literal announced at `literalBytes`. The literal's octets are sent
 * only when `sendOctets` is set, so an announced size the client must refuse costs no transfer;
 * otherwise the server hangs up right after the announcement.
 */
async function startLiteralServer(literalBytes: number, sendOctets: boolean) {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
    });
    socket.on('error', () => {});
    socket.write('* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] ready\r\n');
    let pending = '';
    socket.on('data', (data: Buffer) => {
      pending += data.toString('latin1');
      let end = pending.indexOf('\r\n');
      while (end >= 0) {
        const [tag, command] = pending.slice(0, end).split(' ');
        pending = pending.slice(end + 2);
        end = pending.indexOf('\r\n');
        const verb = (command ?? '').toUpperCase();
        if (verb === 'CAPABILITY') {
          socket.write(`* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n${tag} OK done\r\n`);
        } else if (verb === 'LOGIN') {
          socket.write(`${tag} OK logged in\r\n`);
        } else if (verb === 'SELECT' || verb === 'EXAMINE') {
          socket.write(
            `* 1 EXISTS\r\n* OK [UIDVALIDITY 7] ok\r\n* OK [UIDNEXT 2] ok\r\n${tag} OK [READ-WRITE] selected\r\n`,
          );
        } else if (verb === 'UID') {
          socket.write(`* 1 FETCH (UID 1 BODY[TEXT] {${literalBytes}}\r\n`);
          if (sendOctets) {
            socket.write(Buffer.alloc(literalBytes, 0x61));
            socket.write(`)\r\n${tag} OK fetched\r\n`);
          } else {
            // A client that waits for the octets then sees the connection close instead.
            socket.end();
          }
        } else if (verb === 'LOGOUT') {
          socket.end(`* BYE bye\r\n${tag} OK bye\r\n`);
        } else {
          socket.write(`${tag} OK done\r\n`);
        }
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    port,
    close: async () => {
      sockets.forEach((socket) => {
        socket.destroy();
      });
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

function localAccount(port: number): AccountConfig {
  return {
    name: 'local',
    email: 'user@example.test',
    username: 'user',
    imap: { host: '127.0.0.1', port, tls: false, starttls: false, verifySsl: true },
    smtp: { host: '127.0.0.1', port: 1, tls: false, starttls: false, verifySsl: true },
  };
}

/**
 * One FETCH whose answer carries a literal of this size: the octets imapflow returned, or the
 * error the connection emitted (imapflow fails the command itself only as NoConnection).
 */
async function fetchLiteral(literalBytes: number, sendOctets: boolean) {
  const server = await startLiteralServer(literalBytes, sendOctets);
  const account = localAccount(server.port);
  // The connection manager adds the login; these options are the rest of what it passes.
  const client = new ImapFlow({
    ...buildImapFlowOptions(account),
    auth: { user: account.username, pass: 'not-a-secret' },
  });
  let connectionError: string | undefined;
  client.on('error', (err: { code?: string }) => {
    connectionError = err.code;
  });
  try {
    await client.connect();
    await client.mailboxOpen('INBOX');
    const message = await client.fetchOne('1', { uid: true, bodyParts: ['TEXT'] }, { uid: true });
    return { length: message ? message.bodyParts?.get('text')?.length : undefined };
  } catch {
    return { connectionError };
  } finally {
    client.close();
    await server.close();
  }
}

describe('IMAP literal ceiling', () => {
  // A server that ignores a partial FETCH sends the whole part as one literal, and imapflow's own
  // default ceiling is 1 GiB: without a lower one, a single text part could fill the heap.
  it('should refuse a literal one byte over the ceiling before its octets arrive', async () => {
    expect(await fetchLiteral(IMAP_MAX_LITERAL_BYTES + 1, false)).toEqual({
      connectionError: 'LiteralTooLarge',
    });
  });

  // 64 MiB: room above the 50 MiB savePath cap for a part that arrives whole, far below 1 GiB.
  it('should give every connection a 64 MiB literal ceiling', () => {
    expect({
      ceiling: IMAP_MAX_LITERAL_BYTES,
      connection: buildImapFlowOptions(localAccount(993))?.maxLiteralSize,
    }).toEqual({ ceiling: 64 * 1024 * 1024, connection: 64 * 1024 * 1024 });
  });

  // The largest part download_attachment accepts with savePath arrives whole from such a server.
  it('should accept a literal the size of the largest saved attachment', async () => {
    expect(await fetchLiteral(SAVE_PATH_MAX_BYTES, true)).toEqual({
      length: SAVE_PATH_MAX_BYTES,
    });
  });
});
