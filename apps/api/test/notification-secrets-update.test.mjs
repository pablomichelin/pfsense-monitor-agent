import './synthetic-env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadServiceModule } from './report202-admin-test-support.mjs';

const { NotificationsService } = loadServiceModule('notifications/notifications.service');
const { NodeSecretCryptoService } = loadServiceModule('common/node-secret-crypto.service');

function fixture() {
  const crypto = new NodeSecretCryptoService();
  const original = { smtp_user: 'qa-user', smtp_password: 'old-password', extra: 'preserved' };
  const channel = {
    id: 'qa-channel', type: 'email', name: 'QA', status: 'active', configPublicJson: {},
    secretsEncrypted: crypto.encrypt(JSON.stringify(original)), createdAt: new Date(), updatedAt: new Date(),
  };
  const prisma = {
    notificationChannel: {
      findUnique: async () => ({ ...channel }),
      update: async ({ data }) => {
        for (const [key, value] of Object.entries(data)) if (value !== undefined) channel[key] = value;
        return { ...channel };
      },
    },
    auditLog: { create: async () => ({}) },
  };
  const service = new NotificationsService(prisma, crypto, {});
  const secrets = () => channel.secretsEncrypted ? JSON.parse(crypto.decrypt(channel.secretsEncrypted)) : {};
  return { service, channel, original, secrets };
}

test('SMTP secret patches preserve omitted fields and use the existing encryption service', async () => {
  const { service, channel, original, secrets } = fixture();
  const response = await service.updateChannel(channel.id, { secrets: { smtp_password: ' nova senha 🔒 ' } }, {});
  assert.deepEqual(secrets(), { ...original, smtp_password: ' nova senha 🔒 ' });
  assert.equal(channel.secretsEncrypted.includes('nova senha'), false);
  assert.equal(response.has_secrets, true);
  assert.equal('secretsEncrypted' in response, false);
  await service.updateChannel(channel.id, { secrets: { smtp_user: 'new-user' } }, {});
  assert.deepEqual(secrets(), { ...original, smtp_user: 'new-user', smtp_password: ' nova senha 🔒 ' });
});

test('omitting secrets leaves ciphertext unchanged; null removes one key; {} clears all', async () => {
  const { service, channel, original, secrets } = fixture();
  const ciphertext = channel.secretsEncrypted;
  await service.updateChannel(channel.id, { name: 'Renamed' }, {});
  assert.equal(channel.secretsEncrypted, ciphertext);
  await service.updateChannel(channel.id, { secrets: { smtp_user: null } }, {});
  assert.deepEqual(secrets(), { smtp_password: original.smtp_password, extra: original.extra });
  const response = await service.updateChannel(channel.id, { secrets: {} }, {});
  assert.equal(channel.secretsEncrypted, null);
  assert.equal(response.has_secrets, false);
});

test('a patch does not overwrite stored secrets when their decryption fails', async () => {
  const { service, channel } = fixture();
  channel.secretsEncrypted = 'synthetic-invalid-ciphertext';
  await assert.rejects(service.updateChannel(channel.id, { secrets: { smtp_password: 'new' } }, {}));
  assert.equal(channel.secretsEncrypted, 'synthetic-invalid-ciphertext');
});
