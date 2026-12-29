import assert from 'node:assert/strict';
import test from 'node:test';
import { elements, hookHarness, sourceLoader, textOf } from './source-harness.mjs';

const renderedAt = '2026-11-25T16:12:34Z';

function setup(t) {
  const hooks = hookHarness();
  const sources = [];
  const timers = new Map();
  let nextTimer = 0;
  let refreshes = 0;

  class FakeEventSource {
    static CLOSED = 2;
    readyState = 0;
    listeners = new Map();
    closeCalls = 0;

    constructor(url) {
      assert.equal(url, '/api/realtime/dashboard');
      sources.push(this);
    }

    addEventListener(name, listener) { this.listeners.set(name, listener); }

    removeEventListener(name, listener) {
      assert.equal(this.listeners.get(name), listener);
      this.listeners.delete(name);
    }

    close() {
      this.closeCalls++;
      this.readyState = FakeEventSource.CLOSED;
    }

    emit(name, payload) {
      this.listeners.get(name)?.({ data: JSON.stringify(payload) });
    }
  }

  const previousSource = globalThis.EventSource;
  const previousWindow = globalThis.window;
  globalThis.EventSource = FakeEventSource;
  globalThis.window = {
    setTimeout(callback, delay) {
      timers.set(++nextTimer, { callback, delay });
      return nextTimer;
    },
    clearTimeout(id) { timers.delete(id); },
  };
  t.after(() => {
    if (previousSource === undefined) delete globalThis.EventSource;
    else globalThis.EventSource = previousSource;
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  });

  const router = { refresh() { refreshes++; } };
  const { RealtimeRefresh } = sourceLoader({
    react: hooks.react,
    'next/navigation': { useRouter: () => router },
  })('components/realtime-refresh.tsx');

  return {
    sources,
    timers,
    refreshes: () => refreshes,
    render: (props = {}) => hooks.render(RealtimeRefresh, { renderedAt, ...props }),
    unmount: hooks.unmount,
  };
}

function refreshButton(tree) {
  return elements(tree).find((element) => typeof element.props?.onClick === 'function'
    && textOf(element.props.children) === 'Atualizar agora');
}

test('RealtimeRefresh manual mantém timestamp e atualiza sem abrir SSE', (t) => {
  const qa = setup(t);
  const tree = qa.render({ realtimeEnabled: false });
  assert.equal(qa.sources.length, 0);
  assert.match(textOf(tree), /Atualização manual/);
  assert.match(textOf(tree), /Atualizado\s+13:12:34\s+\(Brasília\)/);
  assert.equal(qa.refreshes(), 0);

  const button = refreshButton(tree);
  assert.ok(button);
  button.props.onClick();
  assert.equal(qa.refreshes(), 1);
  assert.equal(qa.sources.length, 0);
  assert.equal(qa.timers.size, 0);

  const updated = qa.render({ realtimeEnabled: false, renderedAt: '2026-11-25T16:12:52Z' });
  assert.match(textOf(updated), /Atualizado\s+13:12:52\s+\(Brasília\)/);
  qa.unmount();
});

test('RealtimeRefresh padrão abre SSE e oferece atualização manual apenas quando CLOSED', (t) => {
  const qa = setup(t);
  assert.equal(refreshButton(qa.render()), undefined);
  assert.equal(qa.sources.length, 1);
  const [source] = qa.sources;

  source.emit('error');
  const reconnecting = qa.render();
  assert.match(textOf(reconnecting), /Tempo real reconectando/);
  assert.equal(refreshButton(reconnecting), undefined);

  source.readyState = 1;
  source.emit('open');
  const live = qa.render();
  assert.match(textOf(live), /Tempo real ativo/);
  assert.equal(refreshButton(live), undefined);
  assert.equal(qa.timers.size, 1);
  assert.equal([...qa.timers.values()][0].delay, 1200);

  source.readyState = 2;
  source.emit('error');
  const closed = qa.render();
  assert.match(textOf(closed), /Tempo real desconectado/);
  assert.match(textOf(closed), /Atualizado\s+13:12:34\s+\(Brasília\)/);
  const button = refreshButton(closed);
  assert.ok(button);
  button.props.onClick();
  assert.equal(qa.refreshes(), 1);
  assert.equal(qa.sources.length, 1);
  assert.deepEqual([...qa.timers.values()].map(({ delay }) => delay), [2000]);
  assert.match(textOf(qa.render()), /Tempo real desconectado/);
  qa.unmount();
  assert.equal(source.closeCalls, 1);
  assert.equal(source.listeners.size, 0);
  assert.equal(qa.timers.size, 0);
});

test('RealtimeRefresh reabre uma conexão encerrada com espera limitada e restaura o tempo real', (t) => {
  const qa = setup(t);
  qa.render();
  for (const delay of [2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
    const source = qa.sources.at(-1);
    source.readyState = 2;
    source.emit('error');
    source.emit('error');
    assert.equal(qa.timers.size, 1);
    const [[id, retry]] = qa.timers;
    assert.equal(retry.delay, delay);
    qa.timers.delete(id);
    retry.callback();
    assert.equal(source.closeCalls, 1);
    assert.equal(source.listeners.size, 0);
  }
  const restored = qa.sources.at(-1);
  restored.readyState = 1;
  restored.emit('open');
  assert.match(textOf(qa.render()), /Tempo real ativo/);
  assert.deepEqual([...qa.timers.values()].map(({ delay }) => delay), [1200]);
  qa.unmount();
  assert.equal(restored.closeCalls, 1);
  assert.equal(qa.timers.size, 0);
});

test('RealtimeRefresh troca de modo limpando stream, listeners e timer', (t) => {
  const qa = setup(t);
  qa.render();
  const [first] = qa.sources;
  first.readyState = 1;
  first.emit('open');
  first.emit('dashboard.refresh', { source: 'heartbeat_ingested', occurred_at: renderedAt });
  assert.match(textOf(qa.render()), /heartbeat/);
  assert.equal(qa.timers.size, 1);

  const manual = qa.render({ realtimeEnabled: false });
  assert.match(textOf(manual), /Atualização manual/);
  assert.doesNotMatch(textOf(manual), /heartbeat/);
  assert.equal(qa.sources.length, 1);
  assert.equal(first.closeCalls, 1);
  assert.equal(first.listeners.size, 0);
  assert.equal(qa.timers.size, 0);

  qa.render({ realtimeEnabled: true });
  assert.equal(qa.sources.length, 2);
  const second = qa.sources[1];
  second.readyState = 1;
  second.emit('open');
  assert.equal(qa.timers.size, 1);
  qa.unmount();
  assert.equal(second.closeCalls, 1);
  assert.equal(second.listeners.size, 0);
  assert.equal(qa.timers.size, 0);
});

const alertEvent = {
  event_id: 'dashboard-alert-1', source: 'alert_changed', occurred_at: renderedAt,
  node_id: 'synthetic-node', client_id: 'synthetic-client', reason: 'alert.acknowledge',
};

test('RealtimeRefresh accepts alert changes without a heartbeat and coalesces refreshes', t => {
  const qa = setup(t);
  qa.render();
  const [source] = qa.sources;
  source.emit('dashboard.refresh', alertEvent);
  source.emit('dashboard.refresh', { ...alertEvent, event_id: 'dashboard-alert-2', reason: 'alert.resolve' });
  assert.match(textOf(qa.render()), /alerta/);
  assert.equal(qa.timers.size, 1);
  const [[id, timer]] = qa.timers;
  assert.equal(timer.delay, 1200);
  qa.timers.delete(id);
  timer.callback();
  assert.equal(qa.refreshes(), 1);
  qa.unmount();
});

test('RealtimeRefresh routes alert changes only to the matching node detail', t => {
  const qa = setup(t);
  qa.render({ scope: 'node', nodeId: 'synthetic-node' });
  const [source] = qa.sources;
  source.emit('dashboard.refresh', { ...alertEvent, node_id: 'other-node' });
  source.emit('dashboard.refresh', {
    event_id: alertEvent.event_id, source: alertEvent.source,
    occurred_at: alertEvent.occurred_at, reason: alertEvent.reason,
  });
  assert.equal(qa.timers.size, 0);
  source.emit('dashboard.refresh', alertEvent);
  assert.equal(qa.timers.size, 1);
  qa.unmount();
});

test('RealtimeRefresh validates alert event source, date, id and optional scope fields', t => {
  const qa = setup(t);
  qa.render();
  const [source] = qa.sources;
  for (const payload of [null, [], 1, 'alert_changed',
    { ...alertEvent, source: 'unknown' }, { ...alertEvent, source: ['alert_changed'] },
    { ...alertEvent, occurred_at: 'invalid' },
    { ...alertEvent, occurred_at: 0 }, { ...alertEvent, event_id: undefined },
    { ...alertEvent, event_id: '' }, { ...alertEvent, node_id: 42 },
    { ...alertEvent, client_id: {} }, { ...alertEvent, reason: [] },
  ]) source.emit('dashboard.refresh', payload);
  assert.equal(qa.timers.size, 0);
  assert.equal(qa.refreshes(), 0);
  // The existing stream may remove identity outside the recipient's scope.
  source.emit('dashboard.refresh', {
    event_id: alertEvent.event_id, source: alertEvent.source, occurred_at: alertEvent.occurred_at,
  });
  assert.equal(qa.timers.size, 1);
  qa.unmount();
});
