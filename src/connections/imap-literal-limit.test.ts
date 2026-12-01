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

type FetchAnswer = (socket: net.Socket, tag: string) => void;

/**
 * Speaks just enough IMAP for imapflow to log in, select INBOX and send one UID FETCH, which
 * `answer` replies to with whatever response the test constructs.
 */
async function startScriptedServer(answer: FetchAnswer) {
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
          answer(socket, tag ?? '');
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

/**
 * A BODY[TEXT] literal announced at `literalBytes`. Its octets are sent only when `sendOctets` is
 * set, so an announced size the client must refuse costs no transfer; otherwise the server hangs
 * up right after the announcement.
 */
function literalAnswer(literalBytes: number, sendOctets: boolean): FetchAnswer {
  return (socket, tag) => {
    socket.write(`* 1 FETCH (UID 1 BODY[TEXT] {${literalBytes}}\r\n`);
    if (sendOctets) {
      socket.write(Buffer.alloc(literalBytes, 0x61));
      socket.write(`)\r\n${tag} OK fetched\r\n`);
    } else {
      // A client that waits for the octets then sees the connection close instead.
      socket.end();
    }
  };
}

/** A FETCH line with no literal, `lineBytes` long before its CRLF, from a server that then hangs up. */
function longLineAnswer(lineBytes: number): FetchAnswer {
  return (socket) => {
    const head = '* 1 FETCH (UID 1 BODY[TEXT] "';
    socket.write(head);
    socket.write(Buffer.alloc(lineBytes - head.length - 2, 0x61));
    socket.end('")\r\n');
  };
}

/** One FETCH response carrying a full first literal, then announcing a second one and hanging up. */
function twoLiteralAnswer(firstBytes: number, secondBytes: number): FetchAnswer {
  return (socket) => {
    socket.write(`* 1 FETCH (UID 1 BODY[1] {${firstBytes}}\r\n`);
    socket.write(Buffer.alloc(firstBytes, 0x61));
    socket.end(` BODY[2] {${secondBytes}}\r\n`);
  };
}

/** A complete FETCH response: BODY[TEXT] as a `textBytes` literal, then BODY[1] as a `secondBytes` one. */
function literalPairAnswer(textBytes: number, secondBytes: number): FetchAnswer {
  return (socket, tag) => {
    socket.write(`* 1 FETCH (UID 1 BODY[TEXT] {${textBytes}}\r\n`);
    socket.write(Buffer.alloc(textBytes, 0x61));
    socket.write(` BODY[1] {${secondBytes}}\r\n`);
    socket.write(Buffer.alloc(secondBytes, 0x62));
    socket.write(`)\r\n${tag} OK fetched\r\n`);
  };
}

/** A complete FETCH response whose one line, CRLF included, is `lineBytes` long, with no literal. */
function quotedLineAnswer(lineBytes: number): FetchAnswer {
  return (socket, tag) => {
    const head = '* 1 FETCH (UID 1 BODY[TEXT] "';
    const tail = '")\r\n';
    socket.write(head);
    socket.write(Buffer.alloc(lineBytes - head.length - tail.length, 0x61));
    socket.write(`${tail}${tag} OK fetched\r\n`);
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
 * One FETCH answered by `answer`: the BODY[TEXT] octets imapflow returned, or the error the
 * connection emitted (imapflow fails the command itself only as NoConnection). `extra` is what a
 * caller such as the watcher passes on top of the account.
 */
async function fetchWith(answer: FetchAnswer, extra: Record<string, unknown> = {}) {
  const server = await startScriptedServer(answer);
  const account = localAccount(server.port);
  // The connection manager adds the login; these options are the rest of what it passes.
  const client = new ImapFlow({
    ...buildImapFlowOptions(account, extra),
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

const fetchLiteral = async (literalBytes: number, sendOctets: boolean) =>
  fetchWith(literalAnswer(literalBytes, sendOctets));

const MIB = 1024 * 1024;

describe('IMAP literal ceiling', () => {
  // A server that ignores a partial FETCH sends the whole part as one literal, and imapflow's own
  // default ceiling is 1 GiB: without a lower one, a single text part could fill the heap.
  it('should refuse a literal one byte over the ceiling before its octets arrive', async () => {
    expect(await fetchLiteral(IMAP_MAX_LITERAL_BYTES + 1, false)).toEqual({
      connectionError: 'LiteralTooLarge',
    });
  });

  // 64 MiB: room above the 50 MiB savePath cap for a part that arrives whole, far below 1 GiB;
  // one response may hold one such literal and 1 MiB of framing around it.
  it('should give every connection a 64 MiB literal and line ceiling and a 65 MiB response ceiling', () => {
    const options = buildImapFlowOptions(localAccount(993));
    expect({
      ceiling: IMAP_MAX_LITERAL_BYTES,
      literal: options?.maxLiteralSize,
      line: options?.maxLineLength,
      response: options?.maxResponseSize,
    }).toEqual({ ceiling: 64 * MIB, literal: 64 * MIB, line: 64 * MIB, response: 65 * MIB });
  });

  // The largest part download_attachment accepts with savePath arrives whole from such a server.
  it('should accept a literal the size of the largest saved attachment', async () => {
    expect(await fetchLiteral(SAVE_PATH_MAX_BYTES, true)).toEqual({
      length: SAVE_PATH_MAX_BYTES,
    });
  });
});

// The literal ceiling alone leaves imapflow's other defaults: a 1 GiB line and a 2 GiB response.
describe('IMAP response ceilings', () => {
  it('should refuse a line without a literal one byte over 64 MiB', async () => {
    expect(await fetchWith(longLineAnswer(IMAP_MAX_LITERAL_BYTES + 1))).toEqual({
      connectionError: 'LineTooLarge',
    });
  });

  // Each literal is under the literal ceiling; together they are over what one answer may hold.
  it('should refuse a second literal that takes one response past 65 MiB', async () => {
    expect(await fetchWith(twoLiteralAnswer(IMAP_MAX_LITERAL_BYTES, 2 * MIB))).toEqual({
      connectionError: 'ResponseTooLarge',
    });
  });

  it('should receive a line without a literal of exactly 64 MiB', async () => {
    const head = '* 1 FETCH (UID 1 BODY[TEXT] "';
    expect(await fetchWith(quotedLineAnswer(IMAP_MAX_LITERAL_BYTES))).toEqual({
      length: IMAP_MAX_LITERAL_BYTES - head.length - '")\r\n'.length,
    });
  });

  // The framing around the two literals is well under 1 KiB, so these land just under and just
  // over the 65 MiB response ceiling.
  it('should receive a 64 MiB literal and a second one that keeps the response under 65 MiB', async () => {
    expect(await fetchWith(literalPairAnswer(IMAP_MAX_LITERAL_BYTES, MIB - 1024))).toEqual({
      length: IMAP_MAX_LITERAL_BYTES,
    });
  });

  it('should refuse a second literal that takes the response just over 65 MiB', async () => {
    expect(await fetchWith(literalPairAnswer(IMAP_MAX_LITERAL_BYTES, MIB + 1024))).toEqual({
      connectionError: 'ResponseTooLarge',
    });
  });

  // A caller's extra options are spread into the connection options; they must not lift a cap.
  const unlimited = {
    maxLiteralSize: Number.POSITIVE_INFINITY,
    maxLineLength: Number.POSITIVE_INFINITY,
    maxResponseSize: Number.POSITIVE_INFINITY,
  };

  it('should keep the literal ceiling when a caller passes an unlimited one', async () => {
    expect(await fetchWith(literalAnswer(IMAP_MAX_LITERAL_BYTES + 1, false), unlimited)).toEqual({
      connectionError: 'LiteralTooLarge',
    });
  });

  it('should keep the line ceiling when a caller passes an unlimited one', async () => {
    expect(await fetchWith(longLineAnswer(IMAP_MAX_LITERAL_BYTES + 1), unlimited)).toEqual({
      connectionError: 'LineTooLarge',
    });
  });

  it('should keep the response ceiling when a caller passes an unlimited one', async () => {
    expect(await fetchWith(twoLiteralAnswer(IMAP_MAX_LITERAL_BYTES, 2 * MIB), unlimited)).toEqual({
      connectionError: 'ResponseTooLarge',
    });
  });

  // The response cap sits above the literal cap, as imapflow asks: a literal exactly at the
  // ceiling still fits in its response with the framing around it.
  it('should accept a literal of exactly 64 MiB', async () => {
    expect(await fetchLiteral(IMAP_MAX_LITERAL_BYTES, true)).toEqual({
      length: IMAP_MAX_LITERAL_BYTES,
    });
  });
});
