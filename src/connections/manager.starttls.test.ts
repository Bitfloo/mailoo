import { once } from 'node:events';
import type { AddressInfo, Socket } from 'node:net';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import tls from 'node:tls';

import createLoopbackCertificate from '../test-support/loopback-certificate.js';
import ConnectionManager from './manager.js';

function lines(socket: Socket) {
  // A client can reset the socket while closing. Readline forwards socket errors.
  const input = createInterface({ input: socket, crlfDelay: Infinity });
  input.on('error', () => socket.destroy());
  return input;
}

function speakSmtp(socket: tls.TLSSocket, trace: string[]) {
  let data: string[] | undefined;
  lines(socket).on('line', (line) => {
    if (data) {
      if (line === '.') {
        trace.push(data.slice(data.indexOf('') + 1).join('\n'));
        data = undefined;
        socket.write('250 2.0.0 queued\r\n');
      } else {
        data.push(line);
      }
      return;
    }
    const [verb] = line.split(' ');
    if (verb === 'QUIT') {
      socket.end('221 bye\r\n');
      return;
    }
    trace.push(verb);
    if (verb === 'EHLO') socket.write('250-mail.example.test\r\n250 AUTH PLAIN\r\n');
    else if (verb === 'AUTH') socket.write('235 2.7.0 authenticated\r\n');
    else if (verb === 'DATA') {
      data = [];
      socket.write('354 end with a dot\r\n');
    } else socket.write('250 OK\r\n');
  });
}

function speakImap(socket: tls.TLSSocket, trace: string[]) {
  lines(socket).on('line', (line) => {
    const [tag, verb] = line.split(' ');
    if (verb === 'LOGOUT') {
      socket.end(`* BYE bye\r\n${tag} OK bye\r\n`);
      return;
    }
    if (verb === 'CAPABILITY') socket.write('* CAPABILITY IMAP4rev1\r\n');
    if (verb === 'LOGIN' || verb === 'AUTHENTICATE' || verb === 'STATUS') trace.push(verb);
    if (verb === 'STATUS') socket.write('* STATUS INBOX (MESSAGES 7)\r\n');
    socket.write(`${tag} OK done\r\n`);
  });
}

function trustLoopback(cert: Buffer) {
  // Only this fixture's account skips verification on Node 24.0–24.4.
  // eslint-disable-next-line n/no-unsupported-features/node-builtins -- Guarded at runtime since Node 24.5 added thread-local CAs.
  const { setDefaultCACertificates } = tls;
  if (typeof setDefaultCACertificates !== 'function') return false;
  const previous = tls.getCACertificates();
  setDefaultCACertificates([cert]);
  onTestFinished(() => setDefaultCACertificates(previous));
  return true;
}

type Protocol = 'smtp' | 'imap';

function recordSession(socket: Socket, protocol: Protocol, secureContext: tls.SecureContext) {
  const trace: string[] = [];
  const plain = lines(socket);
  const smtp = protocol === 'smtp';
  const askCapabilities = smtp ? 'EHLO' : 'CAPABILITY';
  const speak = smtp ? speakSmtp : speakImap;
  socket.write(smtp ? '220 mail.example.test ESMTP\r\n' : '* OK ready\r\n');
  plain.on('line', (line) => {
    const [tag, command] = line.split(' ');
    const verb = smtp ? tag : command;
    if (verb === askCapabilities) {
      socket.write(
        smtp
          ? '250-mail.example.test\r\n250 STARTTLS\r\n'
          : `* CAPABILITY IMAP4rev1 STARTTLS\r\n${tag} OK done\r\n`,
      );
      return;
    }
    trace.push(verb);
    plain.close();
    if (verb !== 'STARTTLS') {
      socket.end(smtp ? '530 STARTTLS required\r\n' : `${tag} NO STARTTLS required\r\n`);
      return;
    }
    socket.write(smtp ? '220 ready for TLS\r\n' : `${tag} OK begin TLS\r\n`);
    const encrypted = new tls.TLSSocket(socket, { isServer: true, secureContext });
    encrypted.on('error', () => encrypted.destroy());
    encrypted.once('secure', () => {
      trace.push('TLS');
      speak(encrypted, trace);
    });
  });
  return trace;
}

async function startServer(protocol: Protocol, trust: 'trusted' | 'untrusted' = 'trusted') {
  const certificate = await createLoopbackCertificate();
  const secureContext = tls.createSecureContext(certificate);
  const sessions: string[][] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    sessions.push(recordSession(socket, protocol, secureContext));
  });
  const verifySsl = trust === 'untrusted' || trustLoopback(certificate.cert);
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const { port } = server.address() as AddressInfo;
  const endpoint = { host: '127.0.0.1', port, tls: false, starttls: true, verifySsl };
  const manager = new ConnectionManager([
    {
      name: 'local',
      email: 'user@example.test',
      username: 'user',
      password: 'not-a-secret',
      smtp: endpoint,
      imap: endpoint,
    },
  ]);

  onTestFinished(async () => {
    try {
      await manager.closeAll();
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });
  return { manager, sessions };
}

describe('ConnectionManager STARTTLS', () => {
  it('should upgrade both SMTP verification and delivery before authenticating', async () => {
    const { manager, sessions } = await startServer('smtp');
    const transport = await manager.getSmtpTransport();
    const sent = await transport.sendMail({
      from: 'user@example.test',
      to: 'recipient@example.test',
      text: 'Encrypted delivery',
    });
    expect({ sessions, accepted: sent.accepted }).toEqual({
      sessions: [
        ['STARTTLS', 'TLS', 'EHLO', 'AUTH'],
        ['STARTTLS', 'TLS', 'EHLO', 'AUTH', 'MAIL', 'RCPT', 'DATA', 'Encrypted delivery'],
      ],
      accepted: ['recipient@example.test'],
    });
  });

  it('should upgrade IMAP before LOGIN and read the mailbox status over TLS', async () => {
    const { manager, sessions } = await startServer('imap');
    const client = await manager.getImapClient();
    const status = await client.status('INBOX', { messages: true });
    expect({ sessions, status }).toEqual({
      sessions: [['STARTTLS', 'TLS', 'LOGIN', 'STATUS']],
      status: { path: 'INBOX', messages: 7 },
    });
  });

  it.each(['smtp', 'imap'] as const)(
    'should reject an untrusted %s certificate before sending credentials',
    async (protocol) => {
      const { manager, sessions } = await startServer(protocol, 'untrusted');
      const attempt = protocol === 'smtp' ? manager.getSmtpTransport() : manager.getImapClient();
      const error = await attempt.then(
        () => null,
        (err: Error) => err.message,
      );
      // The server can finish its part of the handshake before the client rejects the certificate.
      const commands = sessions.map((trace) => trace.filter((event) => event !== 'TLS'));
      expect({ error, commands }).toEqual({
        error: expect.stringMatching(/self.signed|certificate|unable to verify/i),
        commands: [['STARTTLS']],
      });
    },
  );
});
