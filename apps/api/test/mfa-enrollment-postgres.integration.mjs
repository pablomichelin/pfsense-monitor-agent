import './synthetic-env.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const qaUrl = process.env.MFA_ENROLLMENT_PG_URL;
// Never fall back to the application's database, even if it is configured.
process.env.DATABASE_URL = 'postgresql://never:never@127.0.0.1:1/never_connect';
const require = createRequire(import.meta.url);
const { PrismaClient } = require('@prisma/client');
const ts = require('typescript');
const { authenticator } = require('otplib');
const hash = (value) => createHash('sha256').update(value).digest('hex');

const previousLoader = require.extensions['.ts'];
require.extensions['.ts'] = (mod, filename) => {
  const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
      experimentalDecorators: true, emitDecoratorMetadata: true, esModuleInterop: true,
    },
  });
  mod._compile(outputText, filename);
};
let MfaService, AuditService, NodeSecretCryptoService, appConfig;
try {
  ({ MfaService } = require('../src/auth/mfa.service.ts'));
  ({ AuditService } = require('../src/audit/audit.service.ts'));
  ({ NodeSecretCryptoService } = require('../src/common/node-secret-crypto.service.ts'));
  ({ appConfig } = require('../src/config/app-config.ts'));
} finally {
  if (previousLoader) require.extensions['.ts'] = previousLoader;
  else delete require.extensions['.ts'];
}

test('MFA enrollment PG17: audit rollback and concurrent retry return exactly one recovery set', {
  skip: !qaUrl, timeout: 20_000,
}, async (t) => {
  const url = new URL(qaUrl);
  assert.equal(url.protocol, 'postgresql:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '39417');
  assert.equal(url.username, 'qa');
  assert.equal(url.pathname, '/monitor_qa');
  assert.equal(url.search, '');
  url.searchParams.set('connection_limit', '2');
  url.searchParams.set('connect_timeout', '5');
  url.searchParams.set('pool_timeout', '5');
  const a = new PrismaClient({ datasourceUrl: url.toString() });
  const b = new PrismaClient({ datasourceUrl: url.toString() });
  const userId = randomUUID();
  const email = `mfa-enrollment-${userId}@example.invalid`;
  const roleCode = `qa-mfa-${userId}`;
  const auditWhere = { actorId: userId, targetId: userId, action: 'auth.mfa.enabled' };
  let userCreated = false;
  let roleCreated = false;
  t.after(async () => {
    try {
      if (userCreated) {
        await a.auditLog.deleteMany({ where: auditWhere });
        await a.user.deleteMany({ where: { id: userId, email } });
      }
      if (roleCreated) await a.role.deleteMany({ where: { code: roleCode } });
      if (userCreated || roleCreated) t.diagnostic('Removed only this test\'s synthetic user, role and audit rows.');
    } finally {
      await Promise.all([a.$disconnect(), b.$disconnect()]);
    }
  });

  const [identity] = await a.$queryRaw`SELECT current_database() AS db, current_user AS usr,
    current_setting('server_version_num') AS version`;
  assert.equal(identity.db, 'monitor_qa');
  assert.equal(identity.usr, 'qa');
  assert.equal(Math.floor(Number(identity.version) / 10000), 17);
  const sentinel = await a.$queryRaw`SELECT purpose FROM public.report202_qa_sentinel WHERE id = 1`;
  assert.deepEqual(sentinel.map((row) => row.purpose), ['pfs-report202-qa-only-20261102']);

  await a.role.create({ data: { code: roleCode, label: 'QA MFA enrollment fixture' } });
  roleCreated = true;
  const crypto = new NodeSecretCryptoService();
  const secret = authenticator.generateSecret();
  await a.user.create({ data: {
    id: userId, email, role: roleCode, mfaSecret: crypto.encrypt(secret),
    mfaFailedAttemptCount: 2, mfaFailedWindowStart: new Date(),
  } });
  userCreated = true;
  await a.mfaRecoveryCode.create({ data: { userId, codeHash: hash('previous-synthetic-recovery-entry') } });
  const beforeUser = await a.user.findUnique({ where: { id: userId } });
  const beforeCodes = await a.mfaRecoveryCode.findMany({ where: { userId } });
  const audit = new AuditService(a);
  const failing = new MfaService(a, crypto, {
    record: async (event, tx) => {
      assert.ok(tx, 'the audit must use the enrollment transaction');
      await audit.record(event, tx);
      throw new Error('synthetic failure after audit write');
    },
  }, {});

  await assert.rejects(failing.confirmEnrollment({ userId, code: authenticator.generate(secret) }),
    { message: 'synthetic failure after audit write' });
  assert.deepEqual(await b.user.findUnique({ where: { id: userId } }), beforeUser);
  assert.deepEqual(await b.mfaRecoveryCode.findMany({ where: { userId } }), beforeCodes);
  assert.equal(await b.auditLog.count({ where: auditWhere }), 0);

  const services = [new MfaService(a, crypto, audit, {}), new MfaService(b, crypto, new AuditService(b), {})];
  const attempts = await Promise.allSettled(services.map((service) => service.confirmEnrollment({
    userId, code: authenticator.generate(secret), ipAddress: '192.0.2.47',
  })));
  const successes = attempts.filter((result) => result.status === 'fulfilled');
  const failures = attempts.filter((result) => result.status === 'rejected');
  assert.equal(successes.length, 1);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].reason.message, 'MFA already enabled');
  const codes = successes[0].value.recovery_codes;
  assert.equal(codes.length, appConfig.mfa.recoveryCodeCount);
  const storedCodes = await a.mfaRecoveryCode.findMany({ where: { userId, usedAt: null } });
  assert.deepEqual(storedCodes.map((row) => row.codeHash).sort(), codes.map((code) => hash(code.replace('-', ''))).sort());
  const enabled = await a.user.findUnique({ where: { id: userId } });
  assert.equal(enabled.mfaEnabled, true);
  assert.equal(enabled.mfaSecret, beforeUser.mfaSecret);
  assert.equal(enabled.role, beforeUser.role);
  assert.equal(enabled.mfaFailedAttemptCount, 0);
  const audits = await a.auditLog.findMany({ where: auditWhere });
  assert.equal(audits.length, 1);
  assert.equal(audits[0].actorRole, roleCode);
  assert.equal(audits[0].ipAddress, '192.0.2.47');
});
