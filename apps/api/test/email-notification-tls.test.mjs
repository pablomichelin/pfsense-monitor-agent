import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createSecureContext, createServer as createTlsServer, TLSSocket } from 'node:tls';
import { loadServiceModule } from './report202-admin-test-support.mjs';

const { EmailNotificationProvider } = loadServiceModule('notifications/providers/email.provider');
// This ephemeral key/certificate is only for loopback SMTP, never a production credential.
const directory = mkdtempSync(join(tmpdir(), 'pfs-smtp-tls-'));
after(() => rmSync(directory, { recursive: true, force: true }));
const certFile = join(directory, 'cert.pem');
const keyFile = join(directory, 'key.pem');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
  '-keyout', keyFile, '-out', certFile, '-subj', '/CN=localhost',
  '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'pipe', timeout: 15000 });
const certificate = { cert: readFileSync(certFile), key: readFileSync(keyFile) };
const secureContext = createSecureContext(certificate);
const message = { subject: 'Alerta sintético', body: '.Olá 🔒\n..Fim' };
const secrets = { smtp_user: 'qa-user', smtp_password: 'qa-password' };

async function smtpServer(t, { implicit = false, advertise = true, rejectUpgrade = false } = {}) {
  const commands = [];
  const accepted = [];
  const connections = new Set();
  function session(socket, encrypted, greeting = true) {
    socket.on('error', () => {});
    socket.setEncoding('utf8');
    let buffer = '';
    let authStage = 0;
    let readingData = false;
    function onData(chunk) {
      buffer += chunk;
      if (readingData) {
        if (!buffer.endsWith('\r\n.\r\n')) return;
        accepted.push(buffer);
        buffer = '';
        readingData = false;
        socket.write('250 Message queued\r\n');
        return;
      }
      if (!buffer.endsWith('\r\n')) return;
      const command = buffer.slice(0, -2);
      buffer = '';
      commands.push(command);
      if (command.startsWith('EHLO')) {
        socket.write(!encrypted && advertise ? '250-localhost\r\n250-STARTTLS\r\n250 AUTH LOGIN\r\n' : '250 AUTH LOGIN\r\n');
      } else if (command === 'STARTTLS') {
        if (rejectUpgrade) { socket.end('454 TLS unavailable\r\n'); return; }
        socket.removeListener('data', onData);
        socket.write('220 Begin TLS\r\n');
        session(new TLSSocket(socket, { isServer: true, secureContext }), true, false);
      } else if (command === 'AUTH LOGIN') {
        if (!encrypted) { socket.end('530 Must issue STARTTLS first\r\n'); return; }
        authStage = 1;
        socket.write('334 Username\r\n');
      } else if (authStage === 1) {
        assert.equal(command, Buffer.from(secrets.smtp_user).toString('base64'));
        authStage = 2;
        socket.write('334 Password\r\n');
      } else if (authStage === 2) {
        assert.equal(command, Buffer.from(secrets.smtp_password).toString('base64'));
        authStage = 0;
        socket.write('235 Authenticated\r\n');
      } else if (command === 'DATA') {
        readingData = true;
        socket.write('354 Send data\r\n');
      } else if (command === 'QUIT') socket.end('221 Bye\r\n');
      else socket.write('250 OK\r\n');
    }
    socket.on('data', onData);
    if (greeting) socket.write('220 localhost SMTP ready\r\n');
  }
  const server = implicit ? createTlsServer(certificate, socket => session(socket, true))
    : createServer(socket => session(socket, false));
  server.on('tlsClientError', () => {});
  server.on('connection', socket => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
  });
  t.after(async () => {
    for (const socket of connections) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  server.listen({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  return { commands, accepted, config: {
    smtp_host: '127.0.0.1', smtp_port: server.address().port,
    from: 'monitor@example.test', to: 'qa@example.test',
  } };
}

async function sendInChild(config, trustCertificate = true) {
  // Extra trust is test-process-only; production certificate verification is unchanged.
  const env = { ...process.env, NODE_EXTRA_CA_CERTS: trustCertificate ? certFile : '' };
  const program = `
    import { loadServiceModule } from ${JSON.stringify(new URL('./report202-admin-test-support.mjs', import.meta.url).href)};
    const { EmailNotificationProvider } = loadServiceModule('notifications/providers/email.provider');
    console.log(JSON.stringify(await new EmailNotificationProvider().send(${JSON.stringify(config)}, ${JSON.stringify(secrets)}, ${JSON.stringify(message)})));
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', program], { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 });
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.on('data', data => { stderr += data; });
  const [code] = await once(child, 'close');
  assert.equal(code, 0, stderr);
  return JSON.parse(stdout);
}

for (const smtp_security of ['auto', 'starttls']) {
  test(`SMTP ${smtp_security} negotiates real local TLS and repeats EHLO before AUTH`, { timeout: 15000 }, async t => {
    const fixture = await smtpServer(t);
    assert.deepEqual(await sendInChild({ ...fixture.config, smtp_security }), { ok: true });
    assert.deepEqual(fixture.commands.slice(0, 4), ['EHLO monitor-pfsense', 'STARTTLS', 'EHLO monitor-pfsense', 'AUTH LOGIN']);
    assert.equal(fixture.accepted.length, 1);
    assert.ok(fixture.accepted[0].includes('..Olá 🔒\r\n...Fim'));
  });
}

test('SMTP implicit TLS delivers through a real local TLS socket', { timeout: 15000 }, async t => {
  const fixture = await smtpServer(t, { implicit: true });
  assert.deepEqual(await sendInChild({ ...fixture.config, smtp_security: 'tls' }), { ok: true });
  assert.equal(fixture.commands[0], 'EHLO monitor-pfsense');
  assert.equal(fixture.commands.includes('STARTTLS'), false);
  assert.equal(fixture.accepted.length, 1);
});

test('SMTP rejects an untrusted TLS certificate without sending credentials', { timeout: 15000 }, async t => {
  const fixture = await smtpServer(t);
  const result = await sendInChild({ ...fixture.config, smtp_security: 'starttls' }, false);
  assert.equal(result.ok, false);
  assert.match(result.error, /certificate|self.signed/i);
  assert.equal(fixture.commands.includes('AUTH LOGIN'), false);
  assert.equal(fixture.accepted.length, 0);
});

test('required STARTTLS fails when absent; automatic mode never downgrades after rejection', async t => {
  const missing = await smtpServer(t, { advertise: false });
  const result = await new EmailNotificationProvider().send({ ...missing.config, smtp_security: 'starttls' }, secrets, message);
  assert.equal(result.ok, false);
  assert.match(result.error, /does not advertise STARTTLS/);
  assert.deepEqual(missing.commands, ['EHLO monitor-pfsense']);
  const rejected = await smtpServer(t, { rejectUpgrade: true });
  const failure = await new EmailNotificationProvider().send(rejected.config, secrets, message);
  assert.equal(failure.ok, false);
  assert.match(failure.error, /454/);
  assert.deepEqual(rejected.commands, ['EHLO monitor-pfsense', 'STARTTLS']);
});

test('explicit plaintext mode keeps local relay support even when TLS is advertised', async t => {
  const fixture = await smtpServer(t);
  assert.deepEqual(await new EmailNotificationProvider().send({ ...fixture.config, smtp_security: 'none' }, {}, message), { ok: true });
  assert.equal(fixture.commands.includes('STARTTLS'), false);
  assert.equal(fixture.accepted.length, 1);
});

test('the outer SMTP deadline also bounds a stalled STARTTLS handshake', { timeout: 2000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const handshake = Promise.withResolvers();
  const server = createServer(socket => {
    t.after(() => socket.destroy());
    let upgraded = false;
    socket.on('error', () => {});
    socket.on('data', chunk => {
      if (upgraded) { handshake.resolve(); return; }
      if (chunk.toString().startsWith('EHLO')) socket.write('250-localhost\r\n250 STARTTLS\r\n');
      else if (chunk.toString().startsWith('STARTTLS')) {
        upgraded = true;
        socket.write('220 Begin TLS\r\n');
      }
    });
    socket.write('220 localhost SMTP ready\r\n');
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  server.listen({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const pending = new EmailNotificationProvider().send({ smtp_host: '127.0.0.1', smtp_port: server.address().port,
    smtp_security: 'starttls', from: 'from@example.test', to: 'to@example.test' }, secrets, message);
  await handshake.promise;
  t.mock.timers.tick(30_000);
  assert.deepEqual(await pending, { ok: false, error: 'smtp timeout' });
});
