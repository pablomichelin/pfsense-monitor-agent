import './synthetic-env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

process.env.COMMAND_WORKER_ENABLED = 'true';
process.env.PACKAGE_UPGRADE_MAX_CONCURRENT = '1';
const require = createRequire(import.meta.url);
const ts = require('typescript');
const { PrismaClient } = require('@prisma/client');
const options = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  experimentalDecorators: true, emitDecoratorMetadata: true, esModuleInterop: true,
  strict: true, skipLibCheck: true, moduleResolution: ts.ModuleResolutionKind.Node10,
  noEmit: true, types: ['node'],
  typeRoots: [fileURLToPath(new URL('../node_modules/@types', import.meta.url))] };
const previous = require.extensions['.ts'];
require.extensions['.ts'] = (mod, filename) => mod._compile(
  ts.transpileModule(readFileSync(filename, 'utf8'), { compilerOptions: options }).outputText, filename);
let CommandOrchestratorService, CommandWorkerService, NodeCommandsService, TechniciansService, appConfig;
try {
  ({ CommandOrchestratorService } = require('../src/commands/command-orchestrator.service.ts'));
  ({ CommandWorkerService } = require('../src/commands/command-worker.service.ts'));
  ({ NodeCommandsService } = require('../src/node-commands/node-commands.service.ts'));
  ({ TechniciansService } = require('../src/technicians/technicians.service.ts'));
  ({ appConfig } = require('../src/config/app-config.ts'));
} finally {
  if (previous) require.extensions['.ts'] = previous;
  else delete require.extensions['.ts'];
}

test('fix18 command/technician TypeScript graph', () => {
  const roots = ['commands/command-orchestrator.service.ts', 'commands/command-worker.service.ts',
    'node-commands/node-commands.service.ts', 'technicians/technicians.service.ts']
    .map(file => fileURLToPath(new URL(`../src/${file}`, import.meta.url)));
  const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram(roots, options));
  assert.equal(diagnostics.length, 0, ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCanonicalFileName: x => x, getCurrentDirectory: () => process.cwd(), getNewLine: () => '\n',
  }));
});

const qaUrl = process.env.PFS_COMMAND_FIX18_PG_URL;
const selectedCase = process.env.PFS_COMMAND_FIX18_CASE;
test('fix18 PG17: own UUID fixtures only, transactional queue and technician regressions', {
  skip: !qaUrl, timeout: 60_000,
}, async t => {
  const url = new URL(qaUrl);
  assert.equal(url.hostname, '127.0.0.1'); assert.equal(url.port, '39417');
  assert.equal(url.username, 'qa'); assert.equal(url.pathname, '/monitor_qa');
  assert.equal(url.search, '', 'no connection overrides');
  url.searchParams.set('connection_limit', '4'); url.searchParams.set('connect_timeout', '5');
  const db = new PrismaClient({ datasourceUrl: url.toString() });
  const peer = new PrismaClient({ datasourceUrl: url.toString() });
  let client, technician, site;
  const ownedNodes = [], ownedBatches = [];
  const run = randomUUID();
  t.after(async () => {
    try {
      if (!client) return; // Sentinel validation failed: disconnect without writes.
      const commands = await db.nodeCommand.findMany({ where: { nodeId: { in: ownedNodes } }, select: { id: true } });
      const batches = await db.jobBatch.findMany({ where: { clientId: client?.id ?? run }, select: { id: true } });
      const targets = [...ownedNodes, ...ownedBatches, ...batches.map(x => x.id), ...commands.map(x => x.id)];
      await db.auditLog.deleteMany({ where: { OR: [{ actorId: run }, { targetId: { in: targets } }] } });
      await db.jobBatch.deleteMany({ where: { id: { in: [...ownedBatches, ...batches.map(x => x.id)] } } });
      await db.node.deleteMany({ where: { id: { in: ownedNodes } } });
      if (technician) await db.technician.delete({ where: { id: technician.id } });
      if (site) await db.site.delete({ where: { id: site.id } });
      if (client) await db.client.delete({ where: { id: client.id } });
    } finally { await Promise.allSettled([db.$disconnect(), peer.$disconnect()]); }
  });
  const [identity] = await db.$queryRaw`SELECT current_database() AS db, current_user AS usr, current_setting('server_version_num') AS version`;
  assert.equal(identity.db, 'monitor_qa'); assert.equal(identity.usr, 'qa');
  assert.equal(Math.floor(Number(identity.version) / 10000), 17);
  const sentinel = await db.$queryRaw`SELECT purpose FROM public.report202_qa_sentinel WHERE id = 1`;
  assert.equal(sentinel[0]?.purpose, 'pfs-report202-qa-only-20261102');
  client = await db.client.create({ data: { code: run, name: 'Synthetic fix18 commands' } });
  site = await db.site.create({ data: { clientId: client.id, code: 'synthetic', name: 'Synthetic' } });
  technician = await db.technician.create({ data: { loginUsername: `qa${run.slice(0,8)}`, fullName: 'Synthetic fix18 technician' } });
  const makeNode = async () => {
    const node = await db.node.create({ data: { siteId: site.id, nodeUid: randomUUID(), hostname: 'synthetic.invalid',
      agentVersion: '0.5.35', lastSeenAt: new Date(), localUsersSnapshotJson: [
        { name: 'admin', is_admin: true }, { name: technician.loginUsername, is_admin: true },
      ] } });
    ownedNodes.push(node.id); return node;
  };
  const orchestrator = new CommandOrchestratorService(db);
  const service = new NodeCommandsService(db, {});
  const technicians = new TechniciansService(db, orchestrator, { hasGlobalClientScope: () => true });
  technicians.fetchLatestBackupAtByNode = async ids => new Map(ids.map(id => [id, new Date()]));
  const rawCommand = (node, data = {}) => db.nodeCommand.create({ data: {
    nodeId: node.id, type: 'table_search', payloadJson: {}, expiresAt: new Date(Date.now()+3600_000), ...data,
  } });
  // Only candidate scans are narrowed. Capacity queries retain real global semantics.
  const scoped = new Proxy(db, { get(target, key) {
    if (key === 'nodeCommand') return { ...target.nodeCommand, findMany: args => target.nodeCommand.findMany({
      ...args, where: { ...args.where, nodeId: { in: ownedNodes } },
    }) };
    const value = target[key]; return typeof value === 'function' ? value.bind(target) : value;
  } });
  const check = (name, run) => t.test(name, { skip: !!selectedCase && !name.includes(selectedCase) }, run);
  const ack = (svc, node, command, status='running') => svc.acknowledgeCommand({
    nodeId: node.id, commandId: command.id, credentialId: run, status, deliveryAttempt: command.retryCount,
  });

  await check('revocations expose pending and reconcile success/failure/expiry with historical payloads', async () => {
    for (const type of ['local_user_delete','local_user_disable']) {
      for (const outcome of ['succeeded','failed','expired']) {
        const node = await makeNode();
        const account = await db.technicianNodeAccount.create({ data: {
          nodeId: node.id, technicianId: technician.id, pfsenseUsername: technician.loginUsername, status: 'active',
        } });
        const command = await orchestrator.enqueueCommand({ nodeId: node.id, type,
          payloadJson: { pfsense_username: technician.loginUsername, account_id: account.id } });
        assert.equal((await db.technicianNodeAccount.findUnique({ where: { id: account.id } })).status, 'active');
        assert.equal((await technicians.listNodeAccounts(node.id)).items[0].status, type==='local_user_delete'?'delete_pending':'disable_pending');
        // Emulate the old prematurely finalized row and username-only command.
        await db.technicianNodeAccount.update({ where: { id: account.id }, data: { status: type==='local_user_delete'?'removed':'disabled' } });
        if (outcome === 'expired') {
          await db.nodeCommand.update({ where: { id: command.id }, data: { expiresAt: new Date(Date.now()-1000) } });
          await new NodeCommandsService(scoped, {}).expireStaleCommands('interval');
        } else {
          await service.reportCommandResult({ nodeId: node.id, commandId: command.id, credentialId: run,
            status: outcome, deliveryAttempt: 0, errorMessage: 'synthetic failed execution' });
        }
        const updated = await db.technicianNodeAccount.findUnique({ where: { id: account.id } });
        assert.equal(updated.status, outcome==='succeeded'?(type==='local_user_delete'?'removed':'disabled'):'failed');
        if (outcome!=='succeeded') assert.match(updated.lastError, /synthetic|expired/);
        else assert.ok(updated.lastSyncedAt);
      }
    }
  });

  await check('refused password-reset planning leaves no new pending account or changes to an existing account', async () => {
    const node = await makeNode();
    await rawCommand(node, { type: 'local_user_set_password' });
    const request = { technician_id: technician.id, node_ids: [node.id], password: 'Synthetic-only-pass!', confirm: 'CONFIRMAR' };
    const first = await technicians.createBatchPasswordReset(run, request, {});
    ownedBatches.push(first.batch.batch_id);
    assert.equal(first.summary.failed, 1);
    assert.equal(await db.technicianNodeAccount.count({ where: { nodeId: node.id } }), 0);
    const account = await db.technicianNodeAccount.create({ data: {
      nodeId: node.id, technicianId: technician.id, pfsenseUsername: technician.loginUsername, status: 'active',
    } });
    const second = await technicians.createBatchPasswordReset(run, request, {});
    ownedBatches.push(second.batch.batch_id);
    assert.equal(second.summary.failed, 1);
    assert.deepEqual(await db.technicianNodeAccount.findUnique({ where: { id: account.id } }), account);
  });

  await check('account link and command roll back together on a rejected account write', async () => {
    const node = await makeNode();
    await assert.rejects(orchestrator.enqueueCommand({ nodeId: node.id, type: 'local_user_set_password', payloadJson: {
      technician_id: randomUUID(), account_id: randomUUID(), pfsense_username: 'synthetic', password: 'Synthetic-only-pass!',
    } }));
    assert.equal(await db.nodeCommand.count({ where: { nodeId: node.id } }),0);
  });

  await check('legacy terminal reads and accepted account ownership preserve existing calls', async () => {
    const node = await makeNode();
    const command = await rawCommand(node,{type:'local_user_delete',status:'failed',errorMessage:'synthetic legacy refusal'});
    const account = await db.technicianNodeAccount.create({data:{
      nodeId:node.id,technicianId:technician.id,pfsenseUsername:technician.loginUsername,
      status:'removed',lastCommandId:command.id,
    }});
    const listed = (await technicians.listNodeAccounts(node.id)).items[0];
    assert.equal(listed.status,'failed'); assert.equal(listed.last_error,'synthetic legacy refusal');
    const accepted = await orchestrator.enqueueCommand({nodeId:node.id,type:'local_user_set_password',payloadJson:{
      technician_id:technician.id,account_id:randomUUID(),pfsense_username:technician.loginUsername,password:'Synthetic-only-pass!',
    }});
    assert.equal(accepted.payloadJson.account_id,account.id);
    const linked = await db.technicianNodeAccount.findUnique({where:{id:account.id}});
    assert.equal(linked.status,'password_reset_pending'); assert.equal(linked.lastCommandId,accepted.id);
    assert.equal(linked.pfsenseUsername,technician.loginUsername);
  });

  await check('two retries and concurrent ACKs serialize per node, while indeterminate execution stays blocked', async () => {
    const node = await makeNode();
    const rows = await Promise.all([0,1].map(() => rawCommand(node, { status:'failed', maxRetries:1, completedAt:new Date(), runningAt:null })));
    await Promise.all([new CommandWorkerService(scoped,{},{}).processRetries(), new CommandWorkerService(scoped,{},{}).processRetries()]);
    assert.equal(await db.nodeCommand.count({ where: { nodeId:node.id,status:'pending' } }),1);
    await db.nodeCommand.updateMany({ where: { id:{ in:rows.map(x=>x.id) } }, data:{status:'pending',nextRetryAt:null} });
    const fresh = await db.nodeCommand.findMany({where:{id:{in:rows.map(row=>row.id)}}});
    const outcomes = await Promise.allSettled(fresh.map((row,i)=>ack(i?new NodeCommandsService(peer,{}):service,node,row)));
    assert.equal(outcomes.filter(x=>x.status==='fulfilled'&&x.value.execute).length,1);
    assert.equal(await db.nodeCommand.count({where:{nodeId:node.id,status:'running'}}),1);
    const sensitive = await makeNode();
    const blocked = await rawCommand(sensitive,{type:'local_user_delete',status:'failed',runningAt:new Date(),maxRetries:1});
    await new CommandWorkerService(scoped,{},{}).processRetries();
    assert.equal((await db.nodeCommand.findUnique({where:{id:blocked.id}})).resultJson.execution_recovery_status,'indeterminate');
  });

  await check('retry admission also serializes against a fresh enqueue', async () => {
    const node = await makeNode();
    await rawCommand(node,{status:'failed',maxRetries:1,completedAt:new Date()});
    await Promise.allSettled([
      new CommandWorkerService(scoped,{},{}).processRetries(),
      new CommandOrchestratorService(peer).enqueueCommand({nodeId:node.id,type:'table_search',payloadJson:{ip:'192.0.2.1'}}),
    ]);
    assert.equal(await db.nodeCommand.count({where:{nodeId:node.id,status:'pending'}}),1);
  });

  await check('ACK preserves global capacity across different nodes', async () => {
    const nodes = await Promise.all([makeNode(),makeNode()]);
    const rows = await Promise.all(nodes.map(node=>rawCommand(node,{type:'package_upgrade'})));
    const outcomes = await Promise.allSettled(rows.map((row,i)=>ack(i?new NodeCommandsService(peer,{}):service,nodes[i],row)));
    assert.equal(outcomes.filter(x=>x.status==='fulfilled'&&x.value.execute).length,1);
    assert.equal(await db.nodeCommand.count({where:{id:{in:rows.map(row=>row.id)},status:'running'}}),1);
  });

  await check('maintenance lock order: directed ACK versus terminal/restore interleavings', async () => {
    const timeout = (promise, label) => {
      let timer;
      return Promise.race([promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), 2500);
      })]).finally(() => clearTimeout(timer));
    };
    const cases = [
      ['node_reboot', 'cancel'], ['pfsense_upgrade', 'cancel'],
      ['pfsense_upgrade', 'result-failed'], ['pfsense_upgrade', 'result-succeeded'],
      ['pfsense_upgrade', 'expiry'], ['pfsense_upgrade', 'restore'],
    ];
    for (const [type, mode] of cases) {
      for (const firstName of ['ACK', 'terminal']) {
        const node = await makeNode();
        await db.node.update({ where: { id: node.id }, data: { maintenanceMode: true } });
        const command = await rawCommand(node, { type,
          status: mode === 'restore' ? 'failed' : 'pending',
          expiresAt: new Date(Date.now() + (mode === 'expiry' ? -1000 : 3600_000)),
          payloadJson: { maintenance_mode_before: false, maintenance_mode_toggled: true },
        });
        const locked = Promise.withResolvers();
        const release = Promise.withResolvers();
        const contender = Promise.withResolvers();
        const events = [];
        const instrument = (client, name) => new Proxy(client, { get(target, property) {
          if (property === '$transaction') return (work, options) => target.$transaction(async tx => {
            const [backend] = await tx.$queryRaw`SELECT pg_backend_pid() AS pid`;
            let ownsNode = false;
            const tracked = new Proxy(tx, { get(inner, key) {
              if (key === '$queryRaw') return async (sql, ...values) => {
                if (/FROM nodes[\s\S]*FOR UPDATE/.test(sql.join('?'))) {
                  if (name !== firstName) contender.resolve(backend.pid);
                  const rows = await inner.$queryRaw(sql, ...values);
                  ownsNode = true;
                  events.push(`${name}:node`);
                  if (name === firstName) { locked.resolve(); await release.promise; }
                  return rows;
                }
                return inner.$queryRaw(sql, ...values);
              };
              if (key === 'nodeCommand') return new Proxy(inner.nodeCommand, { get(delegate, method) {
                const original = delegate[method];
                if (['update', 'updateMany'].includes(method)) return (...args) => {
                  assert.equal(ownsNode, true, `${name} must own node BEFORE command write`);
                  events.push(`${name}:command`);
                  return original.apply(delegate, args);
                };
                return typeof original === 'function' ? original.bind(delegate) : original;
              } });
              const value = inner[key]; return typeof value === 'function' ? value.bind(inner) : value;
            } });
            return work(tracked);
          }, { ...options, timeout: 6000, maxWait: 3000 });
          // The expiry scan may only select this case's own UUID.
          if (property === 'nodeCommand') return { ...target.nodeCommand, findMany: args => target.nodeCommand.findMany({
            ...args, where: { ...args.where, nodeId: node.id },
          }) };
          const value = target[property]; return typeof value === 'function' ? value.bind(target) : value;
        } });
        const invoke = (name, client) => {
          const tracked = instrument(client, name);
          const svc = new NodeCommandsService(tracked, {});
          if (name === 'ACK') return ack(svc, node, command);
          if (mode === 'cancel') return new CommandOrchestratorService(tracked).cancelCommand({
            nodeId: node.id, commandId: command.id, cancelledByUserId: run,
          });
          if (mode === 'expiry') return svc.expireStaleCommands('interval');
          if (mode === 'restore') return svc.restoreMaintenanceModeIfNeeded(command, new Date());
          return svc.reportCommandResult({ nodeId: node.id, commandId: command.id, credentialId: run,
            status: mode === 'result-succeeded' ? 'succeeded' : 'failed', deliveryAttempt: 0,
          });
        };
        const settle = promise => promise.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
        const first = settle(invoke(firstName, db));
        let second;
        try {
          await timeout(Promise.race([locked.promise, first.then(outcome => {
            if (!outcome.ok) throw outcome.error;
            throw new Error('first transaction completed without the node lock');
          })]), 'first node lock');
          const secondName = firstName === 'ACK' ? 'terminal' : 'ACK';
          second = settle(invoke(secondName, peer));
          const pid = await timeout(Promise.race([contender.promise, second.then(outcome => {
            if (!outcome.ok) throw outcome.error;
            throw new Error('contender completed without waiting on the node');
          })]), 'contender node lock');
          const deadline = Date.now() + 1500;
          let waiting = false;
          while (Date.now() < deadline) {
            const [activity] = await db.$queryRaw`SELECT wait_event_type FROM pg_stat_activity WHERE pid = ${pid}`;
            if (activity?.wait_event_type === 'Lock') { waiting = true; break; }
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          assert.equal(waiting, true, 'second PG connection must block on node, not hold a command row');
          assert.deepEqual(events, [`${firstName}:node`]);
        } finally { release.resolve(); }
        const outcomes = await Promise.all([first, second]);
        for (const outcome of outcomes) assert.equal(outcome?.ok, true, outcome?.error?.stack);
        const stored = await db.nodeCommand.findUnique({ where: { id: command.id } });
        const expected = { cancel: 'cancelled', expiry: 'expired', restore: 'failed',
          'result-failed': 'failed', 'result-succeeded': 'succeeded' }[mode];
        assert.equal(stored.status, expected);
        assert.equal((await db.node.findUnique({ where: { id: node.id } })).maintenanceMode, false);
        assert.equal(await db.auditLog.count({ where: { targetId: command.id, action: { endsWith: '.maintenance_restored' } } }), 1);
        assert.ok(stored.payloadJson.maintenance_restored_at);
        t.diagnostic(`PG17 ${type} ${mode} ${firstName}-first: contender waited on node; no deadlock; maintenance restored once`);
      }
    }
  });

  await check('idempotent batch follows the original command and closes after its result', async () => {
    const node = await makeNode();
    const input = { commandType:'table_search',nodeIds:[node.id],requestedByUserId:run,clientId:client.id,
      idempotencyPrefix:`fix18-${run}`,payloadByNode:{[node.id]:{ip:'192.0.2.1'}} };
    const first = await orchestrator.createBatch(input);
    const second = await orchestrator.createBatch(input);
    ownedBatches.push(first.batch.batch_id,second.batch.batch_id);
    assert.equal(second.nodes.length,1); assert.equal(second.nodes[0].command_id,first.nodes[0].command_id);
    const command = await db.nodeCommand.findUnique({where:{id:first.nodes[0].command_id}});
    await service.reportCommandResult({nodeId:node.id,commandId:command.id,credentialId:run,status:'succeeded',deliveryAttempt:0});
    await orchestrator.reconcileBatchStatus(second.batch.batch_id);
    const final = await orchestrator.getBatchStatus(second.batch.batch_id);
    assert.equal(final.batch.status,'completed'); assert.equal(final.batch.succeeded_count,1);
    assert.equal((await db.jobBatch.findUnique({where:{id:second.batch.batch_id}})).status,'completed');
  });
});
