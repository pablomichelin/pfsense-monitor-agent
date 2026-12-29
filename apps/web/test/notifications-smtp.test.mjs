import assert from 'node:assert/strict';
import test from 'node:test';
import { elements, hookHarness, sourceLoader, textOf, uiMocks } from './source-harness.mjs';

const base = { name: 'QA SMTP', type: 'email', smtp_host: 'localhost', smtp_port: '587', from: 'from@example.test', to: 'to@example.test' };
const form = values => {
  const data = new FormData();
  for (const [key, value] of Object.entries({ ...base, ...values })) data.set(key, value);
  return data;
};

test('SMTP edit submits only supplied secrets, retains password whitespace and supports explicit removal', async () => {
  const calls = [];
  const { updateNotificationChannelAction } = sourceLoader({
    'next/cache': { revalidatePath() {} },
    '@/lib/api': { updateNotificationChannel: async (id, payload) => { calls.push({ id, payload }); return {}; } },
  })('lib/notifications-actions.ts');
  assert.equal((await updateNotificationChannelAction('qa', form({ smtp_user: '', smtp_password: ' nova senha 🔒 ' }))).ok, true);
  assert.deepEqual(calls.at(-1).payload.secrets, { smtp_password: ' nova senha 🔒 ' });
  await updateNotificationChannelAction('qa', form({ smtp_user: 'new-user', smtp_password: '' }));
  assert.deepEqual(calls.at(-1).payload.secrets, { smtp_user: 'new-user' });
  await updateNotificationChannelAction('qa', form({ smtp_user: '', smtp_password: '' }));
  assert.equal(calls.at(-1).payload.secrets, undefined);
  await updateNotificationChannelAction('qa', form({ smtp_user: 'ignored', remove_smtp_user: 'on', smtp_security: 'none' }));
  assert.deepEqual(calls.at(-1).payload.secrets, { smtp_user: null });
  assert.equal(calls.at(-1).payload.config_public.smtp_security, 'none');
});

test('SMTP create stores the selected security mode and older forms default to automatic', async () => {
  const calls = [];
  const { createNotificationChannelAction } = sourceLoader({
    'next/cache': { revalidatePath() {} },
    '@/lib/api': { createNotificationChannel: async payload => { calls.push(payload); return {}; } },
  })('lib/notifications-actions.ts');
  for (const smtp_security of ['auto', 'starttls', 'tls', 'none']) {
    assert.equal((await createNotificationChannelAction(form({ smtp_security }))).ok, true);
    assert.equal(calls.at(-1).config_public.smtp_security, smtp_security);
  }
  await createNotificationChannelAction(form({}));
  assert.equal(calls.at(-1).config_public.smtp_security, 'auto');
});

test('SMTP edit UI exposes security modes, legacy default, and separate removal checkboxes', () => {
  for (const configured of [undefined, 'starttls', 'tls', 'none']) {
    const harness = hookHarness();
    const { NotificationsAdminPanel } = sourceLoader({
      ...uiMocks, react: harness.react,
      '@/components/confirm-dialog': { ConfirmDialog: 'confirm' }, '@/lib/notifications-actions': {},
    })('components/notifications-admin-panel.tsx');
    const props = {
      status: { enabled: false }, channels: [{ id: 'qa', name: 'QA', type: 'email', status: 'active', has_secrets: true,
        config_public: configured ? { smtp_security: configured } : {} }],
      rules: [], deliveries: [], clients: [], canManage: true, canTest: false,
    };
    const render = () => elements(harness.render(NotificationsAdminPanel, props));
    render().find(element => element.type === 'button' && textOf(element) === 'Editar').props.onClick();
    const fields = render().find(element => element.type?.name === 'ChannelTypeFields');
    const tree = fields.type(fields.props);
    const security = elements(tree).find(element => element.props?.name === 'smtp_security');
    assert.equal(security.props.defaultValue, configured ?? 'auto');
    assert.deepEqual(elements(security).filter(element => element.type === 'option').map(element => element.props.value), ['auto', 'starttls', 'tls', 'none']);
    const removals = elements(tree).filter(element => element.type?.name === 'RemoveSecretField');
    assert.deepEqual(removals.map(element => element.props.name), ['smtp_user', 'smtp_password']);
    for (const removal of removals) {
      assert.ok(elements(removal.type(removal.props)).some(element => element.props?.name === `remove_${removal.props.name}` && element.props.type === 'checkbox'));
    }
    assert.match(textOf(tree), /Certificados TLS são sempre verificados/);
  }
});
