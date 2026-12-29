'use server';

import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { revokeAuthSession } from './api';
import { sanitizeInternalPath } from './internal-path';
import { loginErrorCode } from './login-error';
import { csrfCookieName, sessionCookieName } from './auth-cookie-names';

const apiBaseUrl = process.env.MONITOR_API_BASE_URL?.trim();
// C-MFA: cookie transitorio (httpOnly) que guarda o token do desafio entre as
// duas etapas do login. Curta duracao; nunca trafega na URL.
const mfaChallengeCookieName = 'monitor_pfsense_mfa_challenge';

const requireEnv = (value: string | undefined, key: string): string => {
  if (!value) {
    throw new Error(`${key} is required`);
  }

  return value;
};

const parseSetCookie = (cookieValue: string) => {
  const [nameValue, ...attributes] = cookieValue.split(';').map((part) => part.trim());
  const [name, ...valueParts] = nameValue.split('=');
  const value = decodeURIComponent(valueParts.join('='));

  const options: {
    expires?: Date;
    maxAge?: number;
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: 'lax' | 'strict' | 'none';
    path?: string;
  } = {};

  for (const attribute of attributes) {
    const [rawKey, rawValue] = attribute.split('=');
    const key = rawKey.toLowerCase();

    if (key === 'httponly') {
      options.httpOnly = true;
      continue;
    }

    if (key === 'secure') {
      options.secure = true;
      continue;
    }

    if (key === 'path') {
      options.path = rawValue || '/';
      continue;
    }

    if (key === 'expires' && rawValue) {
      options.expires = new Date(rawValue);
      continue;
    }

    if (key === 'max-age' && rawValue) {
      options.maxAge = Number(rawValue);
      continue;
    }

    if (key === 'samesite' && rawValue) {
      const normalized = rawValue.toLowerCase();
      if (normalized === 'lax' || normalized === 'strict' || normalized === 'none') {
        options.sameSite = normalized;
      }
    }
  }

  return {
    name,
    value,
    options,
  };
};

const getSetCookieValues = (response: Response): string[] => {
  const withHelper = response.headers as Headers & {
    getSetCookie?: () => string[];
  };

  if (typeof withHelper.getSetCookie === 'function') {
    return withHelper.getSetCookie();
  }

  const single = response.headers.get('set-cookie');
  return single ? [single] : [];
};

async function syncCookiesFromApi(response: Response): Promise<void> {
  const cookieStore = await cookies();

  for (const rawCookie of getSetCookieValues(response)) {
    const parsed = parseSetCookie(rawCookie);
    cookieStore.set(parsed.name, parsed.value, parsed.options);
  }
}

export async function loginAction(formData: FormData): Promise<void> {
  const email = String(formData.get('email') ?? '').trim();
  const password = String(formData.get('password') ?? '');
  const nextPath = sanitizeInternalPath(String(formData.get('next') ?? ''));
  const requestHeaders = await headers();

  const response = await fetch(`${requireEnv(apiBaseUrl, 'MONITOR_API_BASE_URL')}/api/v1/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': requestHeaders.get('user-agent') ?? 'monitor-pfsense-web',
      ...(requestHeaders.get('x-forwarded-for')
        ? { 'X-Forwarded-For': requestHeaders.get('x-forwarded-for') as string }
        : {}),
      ...(requestHeaders.get('cf-connecting-ip')
        ? { 'CF-Connecting-IP': requestHeaders.get('cf-connecting-ip') as string }
        : {}),
    },
    body: JSON.stringify({
      email,
      password,
    }),
    cache: 'no-store',
  });

  if (!response.ok) {
    const errorCode = loginErrorCode(response.status);
    const errorUrl = nextPath
      ? `/login?error=${errorCode}&next=${encodeURIComponent(nextPath)}`
      : `/login?error=${errorCode}`;
    redirect(errorUrl);
  }

  const payload = (await response.json().catch(() => ({}))) as {
    mfa_required?: boolean;
    mfa_token?: string;
    mfa_expires_at?: string;
  };

  // C-MFA: se o backend exige TOTP, guarda o token do desafio em cookie httpOnly
  // e leva o usuario para a segunda etapa (sem sessao ainda).
  if (payload.mfa_required && payload.mfa_token) {
    const secure =
      (requestHeaders.get('x-forwarded-proto') ?? '').toLowerCase() === 'https';
    const expiresAt = Date.parse(payload.mfa_expires_at ?? '');
    const maxAge = Number.isFinite(expiresAt)
      ? Math.max(0, Math.floor((expiresAt - Date.now()) / 1000))
      : 300;
    const cookieStore = await cookies();
    cookieStore.set(mfaChallengeCookieName, payload.mfa_token, {
      httpOnly: true,
      sameSite: 'lax',
      secure,
      path: '/',
      maxAge,
    });
    const mfaUrl = nextPath
      ? `/login?mfa=1&next=${encodeURIComponent(nextPath)}`
      : '/login?mfa=1';
    redirect(mfaUrl);
  }

  await syncCookiesFromApi(response);
  redirect(nextPath ?? '/dashboard');
}

export async function loginMfaAction(formData: FormData): Promise<void> {
  const code = String(formData.get('code') ?? '').trim();
  const nextPath = sanitizeInternalPath(String(formData.get('next') ?? ''));
  const requestHeaders = await headers();
  const cookieStore = await cookies();
  const mfaToken = cookieStore.get(mfaChallengeCookieName)?.value;

  if (!mfaToken) {
    redirect('/login?error=1');
  }

  const response = await fetch(
    `${requireEnv(apiBaseUrl, 'MONITOR_API_BASE_URL')}/api/v1/auth/login/mfa`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': requestHeaders.get('user-agent') ?? 'monitor-pfsense-web',
        ...(requestHeaders.get('cf-connecting-ip')
          ? { 'CF-Connecting-IP': requestHeaders.get('cf-connecting-ip') as string }
          : {}),
      },
      body: JSON.stringify({ mfa_token: mfaToken, code }),
      cache: 'no-store',
    },
  );

  if (!response.ok) {
    const errorUrl = nextPath
      ? `/login?mfa=1&error=1&next=${encodeURIComponent(nextPath)}`
      : '/login?mfa=1&error=1';
    redirect(errorUrl);
  }

  await syncCookiesFromApi(response);
  cookieStore.delete(mfaChallengeCookieName);
  redirect(nextPath ?? '/dashboard');
}

export async function logoutAction(): Promise<string | null> {
  const requestHeaders = await headers();
  const cookieStore = await cookies();
  const cookieHeader = cookieStore
    .getAll()
    .map((entry) => `${entry.name}=${encodeURIComponent(entry.value)}`)
    .join('; ');

  const csrfToken = cookieStore.get(csrfCookieName)?.value;

  const failure = 'Não foi possível encerrar a sessão. Tente novamente.';
  let response: Response;
  try {
    response = await fetch(`${requireEnv(apiBaseUrl, 'MONITOR_API_BASE_URL')}/api/v1/auth/logout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookieHeader,
        ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
        ...(requestHeaders.get('cf-connecting-ip')
          ? { 'CF-Connecting-IP': requestHeaders.get('cf-connecting-ip') as string }
          : {}),
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(28_000),
    });
  } catch {
    return failure;
  }
  if (!response.ok) {
    if (response.status !== 401 && response.status !== 403) return failure;
    const payload: { message?: string } | null = await response.json().catch(() => null);
    const sessionUnavailable = response.status === 401
      ? payload?.message === 'invalid session' || payload?.message === 'authentication required'
      : payload?.message === 'user is inactive';
    if (!sessionUnavailable) return failure;
  }

  await syncCookiesFromApi(response);
  cookieStore.delete(sessionCookieName);
  cookieStore.delete(csrfCookieName);
  revalidatePath('/', 'layout');
  revalidatePath('/dashboard');
  revalidatePath('/nodes');
  revalidatePath('/alerts');
  revalidatePath('/bootstrap');
  revalidatePath('/admin');
  revalidatePath('/sessions');
  revalidatePath('/conta');
  redirect('/login');
}

export async function revokeSessionAction(formData: FormData): Promise<void> {
  const sessionId = String(formData.get('session_id') ?? '').trim();
  const returnTo = sanitizeInternalPath(String(formData.get('return_to') ?? ''));
  const url = new URL(returnTo ?? '/sessions', 'https://internal.invalid');
  const filters = url.pathname === '/sessions' ? url.searchParams : new URLSearchParams();
  const destination = (status: 'ok' | 'error', message: string) => {
    filters.set('status', status);
    filters.set('message', message);
    return `/sessions?${filters.toString()}`;
  };

  if (!sessionId) {
    redirect(destination('error', 'Sessão inválida'));
  }

  let redirectTo: string;
  try {
    await revokeAuthSession(sessionId);
    revalidatePath('/sessions');
    redirectTo = destination('ok', 'Sessão revogada');
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Falha ao revogar sessão';
    redirectTo = destination('error', message);
  }
  redirect(redirectTo);
}
