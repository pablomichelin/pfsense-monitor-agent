import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appRequire, loadAdmin, loadServiceModule, validateReport202Url } from './report202-admin-test-support.mjs';
import { sourceLoader } from '../../web/test/source-harness.mjs';

const AdminService = loadAdmin();
const { plainToInstance } = appRequire('class-transformer');
const { validate } = appRequire('class-validator');
const nodeFields = ['display_name', 'management_ip', 'wan_ip', 'remote_access_url', 'ha_role'];
const siteFields = ['city', 'state', 'timezone'];

for (const [module, dtoName, fields] of [
  ['admin/dto/update-node.dto', 'UpdateNodeDto', nodeFields],
  ['admin/dto/update-site.dto', 'UpdateSiteDto', siteFields],
]) test(`${dtoName}: omission, empty text and null are valid partial updates`, async () => {
  const Dto = loadServiceModule(module)[dtoName];
  for (const value of ['', '  ', null, 'new value']) {
    const input = plainToInstance(Dto, Object.fromEntries(fields.map(field => [field, value])));
    assert.deepEqual(await validate(input), []);
  }
  const omitted = plainToInstance(Dto, {});
  assert.deepEqual(await validate(omitted), []);
  for (const field of fields) {
    assert.equal(omitted[field], undefined);
    assert.ok((await validate(plainToInstance(Dto, { [field]: {} }))).length > 0);
  }
});

// Explicit opt-in, fixed local QA endpoint and sentinel before any fixture write.
// No application bootstrap, human users or data outside the owned UUIDs.
const raw = process.env.FIX18_ADMIN_PG_URL;
test('fix18 cadastros: guarded PG17 regressions', { skip: !raw, timeout: 30000 }, async t => {
  const url = validateReport202Url(raw);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '39417');
  const { PrismaClient } = appRequire('@prisma/client');
  const db = new PrismaClient({ datasourceUrl: url.toString() });
  t.after(() => db.$disconnect());
  const [identity] = await db.$queryRaw`SELECT current_database() AS db, current_user AS usr, current_setting('server_version_num')::int AS version`;
  assert.equal(identity.db, 'monitor_qa');
  assert.equal(identity.usr, 'qa');
  assert.ok(identity.version >= 170000 && identity.version < 180000);
  const sentinel = await db.$queryRaw`SELECT purpose FROM public.report202_qa_sentinel WHERE id = 1`;
  assert.deepEqual(sentinel.map(row => row.purpose), ['pfs-report202-qa-only-20261102']);

  const service = connection => new AdminService(connection, {}, {}, {}, { invalidateFiltersCache() {} }, {}, {}, {}, {}, {});
  const admin = service(db);
  async function fixture(t) {
    const id = randomUUID();
    const client = await db.client.create({ data: { name: 'Synthetic client', code: `Legacy_${id}` } });
    const ids = [client.id];
    t.after(async () => {
      await db.auditLog.deleteMany({ where: { targetId: { in: ids } } });
      await db.client.delete({ where: { id: client.id } });
    });
    const site = await db.site.create({ data: { clientId: client.id, name: 'Synthetic site', code: 'LEGACY_SITE', city: 'Old city', state: 'Old state', timezone: 'Etc/UTC' } });
    ids.push(site.id);
    const node = await db.node.create({ data: { siteId: site.id, nodeUid: `fix18-${id}`, hostname: 'fw.example.invalid', displayName: 'Old label', managementIp: '192.0.2.10', wanIp: '198.51.100.10', remoteAccessUrl: 'https://fw.example.invalid', haRole: 'old-role' } });
    ids.push(node.id);
    return { client, site, node };
  }
  const run = (name, fn) => !process.env.FIX18_ADMIN_CASE || process.env.FIX18_ADMIN_CASE === name ? t.test(name, fn) : undefined;

  await run('node clears explicit fields, preserves omitted fields and audits null', async t => {
    const { node } = await fixture(t);
    await admin.updateNode(node.id, { display_name: '', management_ip: null, wan_ip: '  ', ha_role: '' });
    const saved = await db.node.findUniqueOrThrow({ where: { id: node.id } });
    assert.deepEqual([saved.displayName, saved.managementIp, saved.wanIp, saved.haRole], [null, null, null, null]);
    assert.equal(saved.remoteAccessUrl, node.remoteAccessUrl);
    assert.equal(saved.hostname, node.hostname);
    const audit = await db.auditLog.findFirstOrThrow({ where: { targetId: node.id, action: 'admin.node.update' } });
    assert.equal(audit.metadataJson.display_name, null);
    await admin.updateNode(node.id, { remote_access_url: null, display_name: '  New label  ' });
    const next = await db.node.findUniqueOrThrow({ where: { id: node.id } });
    assert.equal(next.remoteAccessUrl, null);
    assert.equal(next.displayName, 'New label');
  });

  await run('site clears explicit fields and preserves legacy identity and omitted timezone', async t => {
    const { site } = await fixture(t);
    await admin.updateSite(site.id, { city: '', state: null });
    const saved = await db.site.findUniqueOrThrow({ where: { id: site.id } });
    assert.deepEqual([saved.city, saved.state], [null, null]);
    assert.deepEqual([saved.code, saved.timezone, saved.clientId], [site.code, site.timezone, site.clientId]);
    await admin.updateSite(site.id, { timezone: '  ', city: '  New city  ' });
    const next = await db.site.findUniqueOrThrow({ where: { id: site.id } });
    assert.equal(next.timezone, null);
    assert.equal(next.city, 'New city');
  });

  await run('independent concurrent partial node edits both survive', async t => {
    const { node } = await fixture(t);
    await Promise.all([
      admin.updateNode(node.id, { display_name: '' }),
      admin.updateNode(node.id, { wan_ip: '198.51.100.20' }),
    ]);
    const saved = await db.node.findUniqueOrThrow({ where: { id: node.id } });
    assert.deepEqual([saved.displayName, saved.wanIp, saved.managementIp], [null, '198.51.100.20', node.managementIp]);
    assert.equal(await db.auditLog.count({ where: { targetId: node.id, action: 'admin.node.update' } }), 2);
  });

  await run('node and site clears roll back if their audit fails', async t => {
    const { node, site } = await fixture(t);
    const failing = service(new Proxy(db, { get(target, key) {
      if (key === '$transaction') return callback => target.$transaction(tx => callback(new Proxy(tx, { get(transaction, property) {
        if (property === 'auditLog') return { create: async () => { throw new Error('synthetic audit failure'); } };
        return typeof transaction[property] === 'function' ? transaction[property].bind(transaction) : transaction[property];
      } })));
      return typeof target[key] === 'function' ? target[key].bind(target) : target[key];
    } }));
    await assert.rejects(failing.updateNode(node.id, { display_name: null }), /synthetic audit failure/);
    await assert.rejects(failing.updateSite(site.id, { city: null }), /synthetic audit failure/);
    assert.equal((await db.node.findUniqueOrThrow({ where: { id: node.id } })).displayName, node.displayName);
    assert.equal((await db.site.findUniqueOrThrow({ where: { id: site.id } })).city, site.city);
    assert.equal(await db.auditLog.count({ where: { targetId: { in: [node.id, site.id] } } }), 0);
  });

  await run('stale real client action preserves deactivation and legacy code', async t => {
    const { client } = await fixture(t);
    const { updateClientAction } = sourceLoader({
      './api': { updateClient: (id, changes) => admin.updateClient(id, changes) },
      'next/cache': { revalidatePath() {} },
      'next/navigation': { redirect(url) { throw Object.assign(new Error('NEXT_REDIRECT'), { url }); } },
      'next/dist/client/components/redirect-error': { isRedirectError: error => error.message === 'NEXT_REDIRECT' },
    })('lib/admin.ts');
    const original = { client_id: client.id, name: client.name, code: client.code, status: 'active', original_name: client.name, original_code: client.code, original_status: 'active' };
    const save = async changes => {
      const form = new FormData();
      for (const [key, value] of Object.entries({ ...original, ...changes })) form.set(key, value);
      await assert.rejects(updateClientAction(form), error => new URL(error.url, 'https://local.invalid').searchParams.get('status') === 'ok');
    };
    await save({ status: 'inactive' });
    await save({ name: 'Renamed client' });
    const saved = await db.client.findUniqueOrThrow({ where: { id: client.id } });
    assert.deepEqual([saved.name, saved.status, saved.code], ['Renamed client', 'inactive', client.code]);
    assert.equal(await db.auditLog.count({ where: { targetId: client.id, action: 'admin.client.update' } }), 2);
  });
});
