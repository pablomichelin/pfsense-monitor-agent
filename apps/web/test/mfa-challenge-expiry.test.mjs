import assert from 'node:assert/strict';
import test from 'node:test';
import { sourceLoader } from './source-harness.mjs';

const initialTime = Date.UTC(2030, 0, 1);
const challengeCookieName = 'monitor_pfsense_mfa_challenge';
const destination = '/sessions?q=lab';

function fixture(t, payload, elapsedMs = 0) {
  t.mock.timers.enable({ apis: ['Date'], now: initialTime });
  t.mock.timers.tick(elapsedMs);
  const previousBase = process.env.MONITOR_API_BASE_URL;
  process.env.MONITOR_API_BASE_URL = 'https://api.example.invalid';
  t.after(() => {
    if (previousBase === undefined) delete process.env.MONITOR_API_BASE_URL;
    else process.env.MONITOR_API_BASE_URL = previousBase;
  });

  const jar = new Map();
  const requests = [];
  const cookieStore = {
    set: (name, value, options) => jar.set(name, {
      value, options,
      expiresAt: options.maxAge === undefined
        ? options.expires?.getTime() ?? Infinity
        : Date.now() + options.maxAge * 1000,
    }),
    get: (name) => {
      const cookie = jar.get(name);
      return cookie && cookie.expiresAt > Date.now() ? { value: cookie.value } : undefined;
    },
    delete: (name) => jar.delete(name),
  };
  const actions = sourceLoader({
    'next/headers': {
      cookies: async () => cookieStore,
      headers: async () => new Headers({ 'x-forwarded-proto': 'https', 'user-agent': 'synthetic-browser' }),
    },
    'next/navigation': {
      redirect: (url) => { throw Object.assign(new Error('Redirect'), { url }); },
    },
    'next/cache': { revalidatePath: () => {} },
    './api': { revokeAuthSession: () => { throw new Error('unexpected session revocation'); } },
    './auth-cookie-names': { sessionCookieName: 'qa_session', csrfCookieName: 'qa_csrf' },
  })('lib/auth.ts');

  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(options.body);
    requests.push({ path, body });
    if (path === '/api/v1/auth/login') {
      assert.deepEqual(body, { email: 'fixture@example.invalid', password: 'synthetic-password' });
      return Response.json({ mfa_required: true, mfa_token: 'synthetic-challenge-token', ...payload });
    }
    assert.equal(path, '/api/v1/auth/login/mfa');
    assert.deepEqual(body, { mfa_token: 'synthetic-challenge-token', code: '123456' });
    const response = Response.json({ ok: true });
    response.headers.append('Set-Cookie', 'qa_session=synthetic-session; Path=/; HttpOnly; Secure; SameSite=Lax');
    response.headers.append('Set-Cookie', 'qa_csrf=synthetic-csrf; Path=/; Secure; SameSite=Lax');
    return response;
  });

  return {
    actions, jar, cookieStore, requests,
    start: async () => {
      const form = new FormData();
      form.set('email', 'fixture@example.invalid');
      form.set('password', 'synthetic-password');
      form.set('next', destination);
      await assert.rejects(actions.loginAction(form),
        (error) => error.url === `/login?mfa=1&next=${encodeURIComponent(destination)}`);
    },
  };
}

for (const { name, expiryMs, elapsedMs = 0, maxAge, invalid } of [
  { name: 'configured ten minute challenge', expiryMs: 600_000, maxAge: 600 },
  { name: 'configured one minute challenge', expiryMs: 60_000, maxAge: 60 },
  { name: 'remaining lifetime after a delayed response', expiryMs: 600_000, elapsedMs: 12_000, maxAge: 588 },
  { name: 'default five minute challenge', expiryMs: 300_000, maxAge: 300 },
  { name: 'already expired challenge', expiryMs: -1000, maxAge: 0 },
  { name: 'legacy response without an expiry', maxAge: 300 },
  { name: 'response with an invalid expiry', invalid: true, maxAge: 300 },
]) {
  test(`MFA cookie respects ${name}`, async (t) => {
    const payload = invalid ? { mfa_expires_at: 'invalid-date' }
      : expiryMs === undefined ? {} : { mfa_expires_at: new Date(initialTime + expiryMs).toISOString() };
    const { start, jar } = fixture(t, payload, elapsedMs);
    await start();
    assert.deepEqual(jar.get(challengeCookieName).options, {
      httpOnly: true, sameSite: 'lax', secure: true, path: '/', maxAge,
    });
  });
}

test('a ten minute challenge completes login after six minutes and clears its cookie', async (t) => {
  const expiresAt = new Date(initialTime + 600_000).toISOString();
  const { actions, start, jar, cookieStore, requests } = fixture(t, { mfa_expires_at: expiresAt });
  await start();
  t.mock.timers.tick(360_000);
  assert.ok(cookieStore.get(challengeCookieName));
  assert.ok(Date.now() < Date.parse(expiresAt));

  const form = new FormData();
  form.set('code', '123456');
  form.set('next', destination);
  await assert.rejects(actions.loginMfaAction(form), (error) => error.url === destination);
  assert.equal(requests.length, 2);
  assert.equal(jar.has(challengeCookieName), false);
  assert.equal(cookieStore.get('qa_session')?.value, 'synthetic-session');
  assert.equal(cookieStore.get('qa_csrf')?.value, 'synthetic-csrf');
});
