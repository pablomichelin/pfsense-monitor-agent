import './synthetic-env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadMonitoringSource } from './monitoring-source-loader.mjs';

const { AlertsService } = loadMonitoringSource('../src/alerts/alerts.service.ts');
const { RealtimeService } = loadMonitoringSource('../src/realtime/realtime.service.ts');

const actor = { userId: 'synthetic-user', email: 'user@qa.invalid', role: 'synthetic' };
const alert = { id: 'synthetic-alert', nodeId: 'synthetic-node', status: 'open' };
const accessPolicy = { assertNodeAccess: async (current, nodeId) => {
  assert.equal(current, actor);
  assert.equal(nodeId, alert.nodeId);
  return 'synthetic-client';
} };

function transitionFixture(t, {
  updated = 1,
  current = { status: 'resolved', acknowledgedAt: null, acknowledgedBy: null },
  auditFails = false,
  commitFails = false,
} = {}) {
  const audits = [];
  const changes = [];
  const realtime = new RealtimeService();
  let committed = false;
  const streams = [null, ['synthetic-client'], ['another-client']].map((scope) => {
    const events = [];
    const subscription = realtime.createDashboardStream(scope).subscribe((event) => {
      if (event.type === 'dashboard.refresh') events.push({ event, committed });
    });
    t.after(() => subscription.unsubscribe());
    return events;
  });
  const tx = {
    alert: {
      updateMany: async ({ where, data }) => {
        assert.deepEqual(where, {
          id: alert.id,
          status: data.status === 'acknowledged' ? 'open' : { not: 'resolved' },
        });
        changes.push(data);
        return { count: updated };
      },
      findUnique: async () => current,
    },
    auditLog: { create: async ({ data }) => {
      if (auditFails) throw new Error('synthetic audit failure');
      audits.push(data);
    } },
  };
  return { changes, audits, streams, realtime, service: new AlertsService({
    alert: { findUnique: async () => alert },
    $transaction: async work => {
      const result = await work(tx);
      if (commitFails) throw new Error('synthetic commit failure');
      committed = true;
      return result;
    },
  }, accessPolicy, realtime) };
}

for (const [action, mutate] of [
  ['acknowledge', (service) => service.acknowledgeAlert(actor, alert.id, actor)],
  ['resolve', (service) => service.resolveAlert(actor, alert.id, { resolution_note: 'QA' }, actor)],
]) {
  test(`${action} refuses to overwrite a resolution after it checked access`, async (t) => {
    const { audits, streams, realtime, service } = transitionFixture(t, { updated: 0 });
    await assert.rejects(mutate(service), { status: 409 });
    assert.deepEqual(audits, []);
    assert.equal(realtime.getDashboardRevision(), 0);
    assert.ok(streams.every(events => events.length === 0));
  });

  test(`${action} commits one audit and one scoped refresh to other sessions`, async (t) => {
    const { audits, changes, streams, realtime, service } = transitionFixture(t);
    const result = await mutate(service);
    assert.equal(result.status, changes[0].status);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].action, `alert.${action}`);
    assert.equal(audits[0].targetId, alert.id);
    assert.equal(realtime.getDashboardRevision(), 1);
    for (const events of streams) {
      assert.equal(events.length, 1);
      assert.equal(events[0].committed, true, 'never announce an uncommitted change');
      assert.equal(events[0].event.data.source, 'alert_changed');
      assert.equal(events[0].event.data.reason, `alert.${action}`);
      assert.ok(Number.isFinite(Date.parse(events[0].event.data.occurred_at)));
    }
    const [global, ownClient, otherClient] = streams.map(events => events[0].event.data);
    assert.deepEqual(ownClient, global);
    assert.equal(ownClient.node_id, alert.nodeId);
    assert.equal(ownClient.client_id, 'synthetic-client');
    assert.deepEqual(otherClient, {
      event_id: global.event_id, source: global.source,
      occurred_at: global.occurred_at, reason: global.reason,
    });
    assert.equal('resolution_note' in global, false);
    assert.equal('acknowledged_by' in global, false);
  });

  for (const failure of ['auditFails', 'commitFails']) {
    test(`${action} emits no refresh if ${failure} rolls back the transition`, async (t) => {
      const { streams, realtime, service } = transitionFixture(t, { [failure]: true });
      await assert.rejects(mutate(service), /synthetic (audit|commit) failure/);
      assert.ok(streams.every(events => events.length === 0));
      assert.equal(realtime.getDashboardRevision(), 0);
    });
  }
}

test('a deleted alert returns 404 if it disappears before the conditional update', async (t) => {
  const { audits, streams, service } = transitionFixture(t, { updated: 0, current: null });
  await assert.rejects(service.acknowledgeAlert(actor, alert.id, actor), { status: 404 });
  assert.deepEqual(audits, []);
  assert.ok(streams.every(events => events.length === 0));
});

test('an acknowledgement retry returns the first operator without another audit or SSE', async (t) => {
  const acknowledgedAt = new Date('2026-11-25T11:00:00Z');
  const acknowledgedBy = 'first-operator@qa.invalid';
  const { audits, streams, realtime, service } = transitionFixture(t, {
    updated: 0, current: { status: 'acknowledged', acknowledgedAt, acknowledgedBy },
  });
  assert.deepEqual(await service.acknowledgeAlert(actor, alert.id, actor), {
    alert_id: alert.id,
    status: 'acknowledged',
    acknowledged_at: acknowledgedAt.toISOString(),
    acknowledged_by: acknowledgedBy,
  });
  assert.deepEqual(audits, []);
  assert.equal(realtime.getDashboardRevision(), 0);
  assert.ok(streams.every(events => events.length === 0));
});
