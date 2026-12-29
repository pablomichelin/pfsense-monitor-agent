import test from 'node:test';
import assert from 'node:assert/strict';
import { deferred, elements, hookHarness, installBrowserFixture, sourceLoader, textOf, uiMocks } from './source-harness.mjs';

const redirect = url => { throw Object.assign(new Error('NEXT_REDIRECT'), { url }); };
const isRedirectError = error => error.message === 'NEXT_REDIRECT';
const getURLFromRedirectError = error => error.url;
const data = values => {
  const form = new FormData();
  for (const [key, value] of Object.entries(values)) form.set(key, value);
  return form;
};
function actions(api) {
  return sourceLoader({
    './api': api, 'next/cache': { revalidatePath() {} },
    'next/navigation': { redirect },
    'next/dist/client/components/redirect-error': { isRedirectError },
  })('lib/admin.ts');
}
const ok = error => error.url?.includes('status=ok') || error.url?.includes('updated=1');

test('node and site actions send explicit empty fields and leave omissions untouched', async () => {
  const calls = [];
  const { updateNodeAction, updateSiteAction } = actions({
    updateNode: async (id, changes) => { calls.push([id, JSON.parse(JSON.stringify(changes))]); },
    updateSite: async (id, changes) => { calls.push([id, JSON.parse(JSON.stringify(changes))]); return { site: { code: 'LEGACY' } }; },
  });
  await assert.rejects(updateNodeAction(data({ node_id: 'n', display_name: '', ha_role: '  ' })), ok);
  assert.deepEqual(calls.at(-1), ['n', { display_name: '', ha_role: '' }]);
  await assert.rejects(updateNodeAction(data({ node_id: 'n', remote_access_url: '' })), ok);
  assert.deepEqual(calls.at(-1), ['n', { remote_access_url: '' }]);
  await assert.rejects(updateSiteAction(data({ site_id: 's', city: '', state: '  ' })), ok);
  assert.deepEqual(calls.at(-1), ['s', { city: '', state: '' }]);
  await assert.rejects(updateSiteAction(data({ site_id: 's', timezone: '', city: ' New city ' })), ok);
  assert.deepEqual(calls.at(-1), ['s', { city: 'New city', timezone: '' }]);
});

test('client action sends only edited fields and preserves legacy forms and intentional status changes', async () => {
  const calls = [];
  const { updateClientAction } = actions({ updateClient: async (id, changes) => {
    calls.push([id, JSON.parse(JSON.stringify(changes))]);
    return { client: { code: 'Legacy_code' } };
  } });
  const original = { client_id: 'c', name: 'Client', code: 'Legacy_code', status: 'active', original_name: 'Client', original_code: 'Legacy_code', original_status: 'active' };
  for (const [changes, expected] of [
    [{ name: 'Renamed' }, { name: 'Renamed' }],
    [{ status: 'inactive' }, { status: 'inactive' }],
    [{}, {}],
    [{ original_status: 'inactive', status: 'active' }, { status: 'active' }],
  ]) {
    await assert.rejects(updateClientAction(data({ ...original, ...changes })), ok);
    assert.deepEqual(calls.at(-1), ['c', expected]);
  }
  await assert.rejects(updateClientAction(data({ client_id: 'c', name: 'Legacy form', status: 'inactive' })), ok);
  assert.deepEqual(calls.at(-1), ['c', { name: 'Legacy form', status: 'inactive' }]);
});

function clientEditor(t, action) {
  installBrowserFixture(t);
  const hooks = hookHarness();
  const { AdminClientsList } = sourceLoader({ ...uiMocks, react: hooks.react,
    '@/components/client-delete-button': { ClientDeleteButton: 'delete-client' },
    '@/lib/admin': { updateClientAction: action },
    'next/dist/client/components/redirect-error': { isRedirectError },
    'next/dist/client/components/redirect': { getURLFromRedirectError },
  })('components/admin-clients-list.tsx');
  const client = { id: 'c', name: 'Client', code: 'Legacy_code', status: 'active', node_count: 0 };
  const props = { clients: [client, { ...client, id: 'other' }], returnTo: '/admin/clientes', canUpdate: true };
  let tree;
  const render = (clients = props.clients) => tree = hooks.render(AdminClientsList, { ...props, clients });
  const form = (id = 'c') => elements(tree).find(element => element.type === 'form'
    && elements(element).some(input => input.props.name === 'client_id' && input.props.value === id));
  const input = (name, id) => elements(form(id)).find(element => element.props.name === name);
  const change = (name, value, id) => input(name, id).props.onChange({ target: { value } });
  const submitted = () => data(Object.fromEntries(elements(form()).filter(element => element.props.name)
    .map(element => [element.props.name, element.props.value])));
  render();
  return { render, input, change, form, submitted, client, hooks };
}

test('client editor renders original values and refreshes untouched status while a name draft survives', t => {
  const f = clientEditor(t, async () => {});
  f.change('name', 'Name draft');
  f.render([{ ...f.client, status: 'inactive' }]);
  assert.equal(f.input('name').props.value, 'Name draft');
  assert.equal(f.input('status').props.value, 'inactive');
  assert.equal(f.input('original_status').props.value, 'inactive');
  assert.equal(f.input('original_code').props.value, 'Legacy_code');
  f.hooks.unmount();
});

for (const completion of ['return', 'success redirect', 'error redirect', 'transport error']) {
  test(`client editor preserves newer drafts and other clients on ${completion}`, async t => {
    const pending = deferred();
    const f = clientEditor(t, () => pending.promise);
    f.change('name', 'Submitted name');
    f.render();
    const saving = f.form().props.action(f.submitted());
    const result = saving.catch(error => error);
    f.render();
    f.change('name', 'New draft');
    f.change('code', 'OTHER-DRAFT', 'other');
    f.render();
    if (completion === 'return') pending.resolve();
    else if (completion === 'transport error') pending.reject(new Error('Synthetic transport error'));
    else pending.reject(Object.assign(new Error('NEXT_REDIRECT'), { url: `/admin/clientes?status=${completion === 'success redirect' ? 'ok' : 'error'}` }));
    await result;
    f.render();
    assert.equal(f.input('name').props.value, 'New draft');
    assert.equal(f.input('code', 'other').props.value, 'OTHER-DRAFT');
    assert.match(textOf(f.render()), /alterações não salvas/);
    f.hooks.unmount();
  });
}

test('returning to the old value during a save remains a new draft after the response', async t => {
  const pending = deferred();
  const f = clientEditor(t, () => pending.promise);
  f.change('name', 'Submitted name');
  f.render();
  const saving = f.form().props.action(f.submitted());
  f.render();
  f.change('name', f.client.name);
  f.render();
  pending.resolve();
  await saving;
  f.render([{ ...f.client, name: 'Submitted name' }]);
  assert.equal(f.input('name').props.value, 'Client');
  f.hooks.unmount();
});

test('successful unchanged save clears only the submitted draft', async t => {
  const pending = deferred();
  const f = clientEditor(t, () => pending.promise);
  f.change('name', 'Submitted name');
  f.render();
  const saving = f.form().props.action(f.submitted());
  pending.resolve();
  await saving;
  f.render([{ ...f.client, name: 'Submitted name' }]);
  assert.equal(f.input('name').props.value, 'Submitted name');
  assert.doesNotMatch(textOf(f.render([{ ...f.client, name: 'Submitted name' }])), /alterações não salvas/);
  f.hooks.unmount();
});

test('prepare installation GET retains Light, selected firewall and filter context', async () => {
  const reveals = [];
  const node = { id: 'fw', hostname: 'fw.example.invalid', node_uid: 'synthetic', node_uid_status: 'active', agent_version: null, last_seen_at: null, client: { name: 'Synthetic' }, site: { name: 'Synthetic site' } };
  const { default: Page } = sourceLoader({ ...uiMocks,
    '@/components/bootstrap-node-picker': { BootstrapNodePicker: 'picker' },
    '@/components/node-pagination': { NodePagination: 'pagination' },
    '@/components/nodes/installation-badge': { InstallationBadge: 'installation' },
    '@/lib/api': {
      ApiError: class extends Error {},
      getSession: async () => ({ permissions: ['bootstrap.view', 'bootstrap.execute', 'firewalls.view'] }),
      getNodesList: async () => ({ items: [node], total: 1, next_cursor: null }),
      getNodesFilters: async () => ({ clients: [], sites: [] }),
      getNodeBootstrapCommand: async (...args) => { reveals.push(args); return null; },
    },
    '@/lib/handle-page-api-error': { handlePageApiError: error => { throw error; } },
    'next/navigation': { redirect },
  })('app/bootstrap/page.tsx');
  for (const mode of ['light', 'normal']) {
    const params = { node_id: 'fw', client_id: 'c', site_id: 's', bucket: 'pending', cursor: 'cursor', search: 'find', heartbeat_mode: mode };
    const tree = await Page({ searchParams: Promise.resolve(params) });
    const form = elements(tree).find(element => element.type === 'form' && elements(element).some(child => child.type === 'picker'));
    assert.ok(form);
    const submitted = new URLSearchParams();
    for (const element of elements(form)) {
      if (element.props.name) submitted.set(element.props.name, element.props.value ?? element.props.defaultValue ?? '');
    }
    submitted.set('node_id', node.id); // BootstrapNodePicker's selection.
    for (const [key, value] of Object.entries(params)) assert.equal(submitted.get(key), value, key);
    await Page({ searchParams: Promise.resolve(Object.fromEntries(submitted)) });
    assert.equal(reveals.at(-1)[3], mode);
  }
});


test('draft guard permits React actions with implicit GET and still protects GET navigation', t => {
  let prompts = 0;
  installBrowserFixture(t, { confirm: () => { prompts++; return false; } });
  const previous = globalThis.HTMLFormElement;
  class Form extends EventTarget {
    constructor(action) { super(); this.method = 'get'; this.action = action; }
    getAttribute(name) { return name === 'action' ? this.action : null; }
  }
  globalThis.HTMLFormElement = Form;
  t.after(() => { if (previous === undefined) delete globalThis.HTMLFormElement; else globalThis.HTMLFormElement = previous; });
  const hooks = hookHarness();
  const { useAdminDraftGuard } = sourceLoader({ ...uiMocks, react: hooks.react,
    '@/components/client-delete-button': { ClientDeleteButton: 'delete-client' },
    '@/lib/admin': { updateClientAction: async () => {} },
  })('components/admin-clients-list.tsx');
  hooks.render(() => { useAdminDraftGuard(true); return null; });
  function submit(action) {
    const event = new Event('submit', { cancelable: true });
    Object.defineProperty(event, 'target', { value: new Form(action) });
    document.dispatchEvent(event);
    return event;
  }
  assert.equal(submit("javascript:throw new Error('React form')").defaultPrevented, false);
  assert.equal(prompts, 0);
  assert.equal(submit('/admin/clientes').defaultPrevented, true);
  assert.equal(prompts, 1);
  hooks.unmount();
});


test('inline client save returns feedback without navigating and preserves omitted status', async () => {
  let sent;
  const { updateClientAction } = actions({ updateClient: async (id, changes) => {
    sent = changes; return { client: { code: 'C1' } };
  } });
  assert.deepEqual(await updateClientAction(data({ client_id: 'c', response_mode: 'inline',
    name: 'New', original_name: 'Old', status: 'active', original_status: 'active', code: 'C1', original_code: 'C1' })),
    { ok: true, message: 'Cliente C1 atualizado.' });
  assert.deepEqual(sent, { name: 'New' });
  const failing = actions({ updateClient: async () => { throw new Error('Synthetic failure'); } });
  assert.deepEqual(await failing.updateClientAction(data({ client_id: 'c', response_mode: 'inline' })),
    { ok: false, message: 'Synthetic failure' });
});
