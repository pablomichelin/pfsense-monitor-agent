import assert from 'node:assert/strict';
import test from 'node:test';
import { loadMonitoringSource } from './monitoring-source-loader.mjs';

process.env.METRIC_ROLLUPS_ENABLED = 'true';
process.env.NODE_DEGRADED_AFTER_SECONDS = '90';
process.env.NODE_OFFLINE_AFTER_SECONDS = '300';
process.env.HEARTBEAT_MAX_SKEW_SECONDS = '300';
const { MetricsSamplerService } = loadMonitoringSource('../src/metrics-history/metrics-sampler.service.ts');
const { aggregateMetricSamples } = loadMonitoringSource('../src/metrics-history/metrics-rollup.util.ts');
const now = new Date('2026-12-29T12:05:00.000Z');
const ago = seconds => new Date(now.getTime() - seconds * 1000);

function node(id, overrides = {}) {
  return {
    id, status: 'online', maintenanceMode: false, lastSeenAt: ago(10), lastHeartbeatSentAt: ago(10),
    cpuPercent: 25, memoryPercent: 50, diskPercent: 75, lastLatencyMs: 7,
    ...overrides,
  };
}

async function sample(t, nodes) {
  t.mock.timers.enable({ apis: ['Date'], now });
  const rows = [];
  const locks = [];
  const sampler = new MetricsSamplerService({
    node: { findMany: async ({ select }) => {
      assert.equal(select.lastHeartbeatSentAt, true);
      return nodes;
    } },
    $executeRaw: (strings, sampledAt, values) => {
      assert.equal(sampledAt.getTime(), now.getTime());
      assert.match(strings.join(' '), /JOIN nodes ON nodes.id = input.node_id/);
      for (let offset = 0; offset < values.values.length; offset += 7) {
        const [nodeId, status, cpuPercent, memoryPercent, diskPercent, latencyMs, availabilityScore]
          = values.values.slice(offset, offset + 7);
        rows.push({ nodeId, status, cpuPercent, memoryPercent, diskPercent, latencyMs, availabilityScore });
      }
      return values.values.length / 7;
    },
    $transaction: async inserts => inserts,
    nodeMetricSample: { deleteMany: async () => ({ count: 0 }) },
  }, {
    tryAcquire: async key => { locks.push(['acquire', key]); return true; },
    release: async key => { locks.push(['release', key]); },
  }, { rollupHourlyBucket: async () => {} });
  await sampler.runSamplingCycle('manual');
  assert.deepEqual(locks, [['acquire', 'metrics_sampler'], ['release', 'metrics_sampler']]);
  return rows;
}

const resources = row => [row.cpuPercent, row.memoryPercent, row.diskPercent, row.latencyMs];

test('fresh measurements, including zero and individual missing fields, stay intact', async t => {
  const rows = await sample(t, [node('fresh'), node('zero', {
    cpuPercent: 0, memoryPercent: null, diskPercent: 0, lastLatencyMs: 0,
  })]);
  assert.deepEqual(resources(rows[0]), [25, 50, 75, 7]);
  assert.deepEqual(resources(rows[1]), [0, null, 0, 0]);
  assert.deepEqual(rows.map(row => row.availabilityScore), [1, 1]);
});

test('offline, unknown and maintenance samples retain availability without repeating old resources', async t => {
  const rows = await sample(t, [
    node('offline', { lastSeenAt: ago(3600), lastHeartbeatSentAt: ago(3600) }),
    node('offline-fast-clock', { lastSeenAt: ago(360), lastHeartbeatSentAt: ago(60) }),
    node('unknown', { lastSeenAt: null, lastHeartbeatSentAt: null }),
    node('maintenance', { maintenanceMode: true, lastSeenAt: ago(3600), lastHeartbeatSentAt: ago(3600) }),
  ]);
  assert.deepEqual(rows.map(row => row.status), ['offline', 'offline', 'unknown', 'maintenance']);
  assert.deepEqual(rows.map(row => row.availabilityScore), [0, 0, 0, 1]);
  for (const row of rows) assert.deepEqual(resources(row), [null, null, null, null]);
});

test('a recent duplicate contact cannot renew the age of the applied resource snapshot', async t => {
  const [row] = await sample(t, [node('fresh-contact-old-snapshot', { lastHeartbeatSentAt: ago(3600) })]);
  assert.equal(row.status, 'online');
  assert.equal(row.availabilityScore, 1);
  assert.deepEqual(resources(row), [null, null, null, null]);
});

test('resource freshness expires at the degraded window while availability is still applied', async t => {
  const rows = await sample(t, [
    node('boundary', { lastSeenAt: ago(90), lastHeartbeatSentAt: ago(90) }),
    node('degraded', { lastSeenAt: ago(91), lastHeartbeatSentAt: ago(91) }),
    node('no-snapshot-time', { lastHeartbeatSentAt: null }),
  ]);
  assert.deepEqual(resources(rows[0]), [25, 50, 75, 7]);
  assert.equal(rows[1].status, 'degraded');
  assert.equal(rows[1].availabilityScore, 1);
  assert.deepEqual(resources(rows[1]), [null, null, null, null]);
  assert.deepEqual(resources(rows[2]), [null, null, null, null]);
});

test('non-finite or out-of-range resources become gaps independently', async t => {
  const rows = await sample(t, [
    node('invalid', { cpuPercent: NaN, memoryPercent: Infinity, diskPercent: -1, lastLatencyMs: -1 }),
    node('partial', { cpuPercent: 101, memoryPercent: 50, diskPercent: 75, lastLatencyMs: 7 }),
  ]);
  assert.deepEqual(resources(rows[0]), [null, null, null, null]);
  assert.deepEqual(resources(rows[1]), [null, 50, 75, 7]);
});

test('future timestamps respect allowed clock skew and invalid dates never renew metrics', async t => {
  const rows = await sample(t, [
    node('allowed-clock-skew', { lastHeartbeatSentAt: ago(-300) }),
    node('future', { lastHeartbeatSentAt: ago(-301) }),
    node('invalid-time', { lastHeartbeatSentAt: new Date('invalid') }),
  ]);
  assert.deepEqual(resources(rows[0]), [25, 50, 75, 7]);
  assert.deepEqual(resources(rows[1]), [null, null, null, null]);
  assert.deepEqual(resources(rows[2]), [null, null, null, null]);
});

test('resource gaps do not contribute repeated values or zeros to the existing rollup', async t => {
  const rows = await sample(t, [
    node('fresh'),
    node('offline', { lastSeenAt: ago(3600), lastHeartbeatSentAt: ago(3600), cpuPercent: 100 }),
  ]);
  const rollup = aggregateMetricSamples(rows);
  assert.equal(rollup.cpu.avg, 25);
  assert.equal(rollup.memory.avg, 50);
  assert.equal(rollup.disk.avg, 75);
  assert.equal(rollup.latency.avg, 7);
  assert.equal(rollup.availabilityPct, 50);
});
