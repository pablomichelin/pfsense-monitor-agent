'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { isRedirectError } from 'next/dist/client/components/redirect-error';
import {
  ApiError,
  createAgentToken,
  createClient,
  createNode,
  createSite,
  createUser,
  deleteClient,
  deleteNode,
  deleteNodesBatch,
  deleteUser,
  getNodeDetails,
  revokeAgentToken,
  revokeAdminUserSession,
  rotateNodeSecret,
  setNodeMaintenance,
  updateClient,
  updateNode,
  updateSite,
  updateUser,
} from './api';

function buildAdminRedirectUrl(
  section: string,
  status: 'ok' | 'error',
  message: string,
  returnTo?: string,
): string {
  const params = new URLSearchParams({ section, status, message });
  const base =
    returnTo && returnTo.startsWith('/admin') ? returnTo.replace(/\?.*$/, '') : '/admin';
  if (base === '/admin/usuarios' && returnTo) {
    const originalQuery = new URLSearchParams(returnTo.split('?')[1] ?? '');
    for (const key of ['showInactive', 'search', 'cursor', 'limit', 'tab']) {
      const value = originalQuery.get(key);
      if (value) params.set(key, value);
    }
    const selected = originalQuery.get('selected');
    if (selected) params.set('selected', selected);
    if (section === 'user-sessions') {
      params.set('tab', 'sessoes');
      // Mesmo uma segunda revogação com mensagem idêntica deve atualizar a lista.
      params.set('rev', String(Date.now()));
    }
  }
  if (base === '/admin/clientes' && returnTo) {
    const originalQuery = new URLSearchParams(returnTo.split('?')[1] ?? '');
    for (const key of ['clientStatus', 'search', 'page', 'limit']) {
      const value = originalQuery.get(key);
      if (value) params.set(key, value);
    }
  }
  return `${base}?${params.toString()}`;
}

const adminRedirect = (
  section: string,
  status: 'ok' | 'error',
  message: string,
  returnTo?: string,
): never => {
  redirect(buildAdminRedirectUrl(section, status, message, returnTo));
};

const normalizeOptional = (value: FormDataEntryValue | null): string | undefined => {
  const normalized = String(value ?? '').trim();
  return normalized ? normalized : undefined;
};

const optionalUpdateText = (formData: FormData, key: string): string | undefined => {
  const value = formData.get(key);
  return typeof value === 'string' ? value.trim() : undefined;
};

const rethrowIfRedirectError = (error: unknown): void => {
  if (isRedirectError(error)) {
    throw error;
  }
};

export async function createClientAction(formData: FormData): Promise<void> {
  try {
    const response = await createClient({
      name: String(formData.get('name') ?? '').trim(),
      status: (normalizeOptional(formData.get('status')) as 'active' | 'inactive' | undefined) ?? 'active',
    });

    revalidatePath('/admin');
    revalidatePath('/nodes');
    revalidatePath('/bootstrap');
    adminRedirect('client', 'ok', `Cliente ${response.client.code} criado.`);
  } catch (error) {
    rethrowIfRedirectError(error);
    const message = error instanceof Error ? error.message : 'Falha ao criar cliente';
    adminRedirect('client', 'error', message);
  }
}

export async function createSiteAction(formData: FormData): Promise<void> {
  try {
    const response = await createSite({
      client_id: String(formData.get('client_id') ?? '').trim(),
      name: String(formData.get('name') ?? '').trim(),
      city: normalizeOptional(formData.get('city')),
      state: normalizeOptional(formData.get('state')),
      timezone: normalizeOptional(formData.get('timezone')),
      status: (normalizeOptional(formData.get('status')) as 'active' | 'inactive' | undefined) ?? 'active',
    });

    revalidatePath('/admin');
    revalidatePath('/nodes');
    revalidatePath('/bootstrap');
    adminRedirect('site', 'ok', `Site ${response.site.code} criado.`);
  } catch (error) {
    rethrowIfRedirectError(error);
    const message = error instanceof Error ? error.message : 'Falha ao criar site';
    adminRedirect('site', 'error', message);
  }
}

export async function updateClientAction(formData: FormData): Promise<void | { ok: boolean; message: string }> {
  const clientId = String(formData.get('client_id') ?? '').trim();
  const returnTo = normalizeOptional(formData.get('returnTo'));
  const inline = formData.get('response_mode') === 'inline';

  if (!clientId) {
    if (inline) return { ok: false, message: 'Cliente não informado.' };
    redirect(returnTo && returnTo.startsWith('/admin') ? returnTo : '/admin');
  }

  try {
    // Originais evitam regravar campos intocados de um formulário antigo.
    // Formulários sem originais mantêm o contrato anterior.
    const changed = (field: string) => !formData.has(`original_${field}`)
      || optionalUpdateText(formData, field) !== optionalUpdateText(formData, `original_${field}`);
    const changes: Parameters<typeof updateClient>[1] = {};
    if (changed('name')) changes.name = normalizeOptional(formData.get('name'));
    if (changed('code')) changes.code = normalizeOptional(formData.get('code'));
    if (changed('status')) changes.status = normalizeOptional(formData.get('status')) as 'active' | 'inactive' | undefined;
    const response = await updateClient(clientId, changes);

    revalidatePath('/admin');
    revalidatePath('/admin/clientes');
    revalidatePath('/nodes');
    if (inline) return { ok: true, message: `Cliente ${response.client.code} atualizado.` };
    adminRedirect('client-edit', 'ok', `Cliente ${response.client.code} atualizado.`, returnTo);
  } catch (error) {
    rethrowIfRedirectError(error);
    const message = error instanceof Error ? error.message : 'Falha ao atualizar cliente';
    if (inline) return { ok: false, message };
    adminRedirect('client-edit', 'error', message, returnTo);
  }
}

export async function deleteClientAction(
  clientId: string,
  returnTo = '/admin/clientes',
): Promise<void> {
  const normalizedId = clientId?.trim() ?? '';
  const safeReturnTo =
    returnTo && returnTo.startsWith('/admin') ? returnTo : '/admin/clientes';
  const baseUrl = safeReturnTo.replace(/\?.*$/, '');

  if (!normalizedId) {
    redirect(baseUrl);
  }

  try {
    await deleteClient(normalizedId);
    revalidatePath('/admin');
    revalidatePath('/admin/clientes');
    revalidatePath('/nodes');
    revalidatePath('/dashboard');
    revalidatePath('/bootstrap');
    redirect(
      buildAdminRedirectUrl('client-delete', 'ok', 'Cliente excluido', safeReturnTo),
    );
  } catch (error) {
    rethrowIfRedirectError(error);
    const message = error instanceof Error ? error.message : 'Falha ao excluir cliente';
    redirect(
      buildAdminRedirectUrl('client-delete', 'error', message, safeReturnTo),
    );
  }
}

export async function updateSiteAction(formData: FormData): Promise<void> {
  const siteId = String(formData.get('site_id') ?? '').trim();
  const returnTo = normalizeOptional(formData.get('returnTo'));

  if (!siteId) {
    redirect(returnTo && returnTo.startsWith('/admin') ? returnTo : '/admin');
  }

  try {
    const response = await updateSite(siteId, {
      name: normalizeOptional(formData.get('name')),
      code: normalizeOptional(formData.get('code')),
      city: optionalUpdateText(formData, 'city'),
      state: optionalUpdateText(formData, 'state'),
      timezone: optionalUpdateText(formData, 'timezone'),
      status:
        (normalizeOptional(formData.get('status')) as 'active' | 'inactive' | undefined) ??
        undefined,
    });

    revalidatePath('/admin');
    revalidatePath('/admin/clientes');
    revalidatePath('/nodes');
    adminRedirect('site-edit', 'ok', `Site ${response.site.code} atualizado.`, returnTo);
  } catch (error) {
    rethrowIfRedirectError(error);
    const message = error instanceof Error ? error.message : 'Falha ao atualizar site';
    adminRedirect('site-edit', 'error', message, returnTo);
  }
}

export async function createNodeAction(formData: FormData): Promise<void> {
  try {
    const siteId = String(formData.get('site_id') ?? '').trim();
    const clientId = String(formData.get('client_id') ?? '').trim();
    const payload: Parameters<typeof createNode>[0] = {
      hostname: String(formData.get('hostname') ?? '').trim(),
      display_name: normalizeOptional(formData.get('display_name')),
      management_ip: normalizeOptional(formData.get('management_ip')),
      wan_ip: normalizeOptional(formData.get('wan_ip')),
      remote_access_url: normalizeOptional(formData.get('remote_access_url')),
      ha_role: normalizeOptional(formData.get('ha_role')),
      maintenance_mode: String(formData.get('maintenance_mode') ?? '') === 'on',
    };
    if (siteId) {
      payload.site_id = siteId;
    } else if (clientId) {
      payload.client_id = clientId;
    }

    const response = await createNode(payload);

    revalidatePath('/admin');
    revalidatePath('/nodes');
    revalidatePath('/bootstrap');
    redirect(`/nodes/${response.node.id}?created=1`);
  } catch (error) {
    rethrowIfRedirectError(error);
    const message = error instanceof Error ? error.message : 'Falha ao criar node';
    adminRedirect('node', 'error', message);
  }
}

function parseClientIds(formData: FormData): string[] {
  return formData
    .getAll('client_ids')
    .map((value) => String(value).trim())
    .filter(Boolean);
}

export async function createUserAction(formData: FormData): Promise<void> {
  try {
    const role =
      (normalizeOptional(formData.get('role')) as
        | 'superadmin'
        | 'admin'
        | 'operator'
        | 'readonly'
        | 'client'
        | undefined) ?? 'readonly';
    const clientIds = parseClientIds(formData);
    const clientId = normalizeOptional(formData.get('client_id'));

    const response = await createUser({
      email: String(formData.get('email') ?? '').trim(),
      display_name: normalizeOptional(formData.get('display_name')),
      password: String(formData.get('password') ?? ''),
      role,
      status:
        (normalizeOptional(formData.get('status')) as 'active' | 'inactive' | undefined) ??
        'active',
      client_id: role === 'client' ? clientId ?? undefined : undefined,
      client_ids:
        role === 'superadmin' || role === 'client'
          ? undefined
          : clientIds,
    });

    revalidatePath('/admin');
    adminRedirect('user', 'ok', `Usuario ${response.user.email} criado.`);
  } catch (error) {
    rethrowIfRedirectError(error);
    const message = error instanceof Error ? error.message : 'Falha ao criar usuario';
    adminRedirect('user', 'error', message);
  }
}

export async function updateUserAction(formData: FormData): Promise<void> {
  const userId = String(formData.get('user_id') ?? '').trim();
  const returnTo = normalizeOptional(formData.get('returnTo'));

  if (!userId) {
    redirect(returnTo && returnTo.startsWith('/admin') ? returnTo : '/admin');
  }

  try {
    const role = normalizeOptional(formData.get('role')) as
      | 'superadmin'
      | 'admin'
      | 'operator'
      | 'readonly'
      | 'client'
      | undefined;
    const clientIds = parseClientIds(formData);
    const clientId = normalizeOptional(formData.get('client_id'));

    // Os originais só decidem quais campos enviar; autorização e validação
    // permanecem na API. Ausência de originais preserva formulários legados.
    const changed = (field: string) => !formData.has(`original_${field}`)
      || String(formData.get(field) ?? '').trim() !== String(formData.get(`original_${field}`) ?? '').trim();
    const payload: Parameters<typeof updateUser>[1] = {};
    if (changed('email')) payload.email = normalizeOptional(formData.get('email'));
    if (changed('display_name')) payload.display_name = String(formData.get('display_name') ?? '').trim();
    const password = normalizeOptional(formData.get('password'));
    if (password) payload.password = password;
    if (changed('role')) payload.role = role;
    if (changed('status')) payload.status = normalizeOptional(formData.get('status')) as 'active' | 'inactive' | undefined;
    const originalIds: unknown = formData.has('original_client_ids')
      ? JSON.parse(String(formData.get('original_client_ids'))) : null;
    const idsChanged = !Array.isArray(originalIds)
      || JSON.stringify([...new Set(clientIds)].sort()) !== JSON.stringify([...new Set(originalIds)].sort());
    const scopeChanged = changed('role') || (formData.get('scope_changed') === '1'
      && (role === 'client' ? changed('client_id') : idsChanged));
    if (scopeChanged) {
      if (role === 'client') payload.client_id = clientId;
      else payload.client_ids = role === 'superadmin' ? [] : clientIds;
    }
    const response = await updateUser(userId, payload);

    revalidatePath('/admin');
    revalidatePath('/admin/usuarios');
    adminRedirect('user-edit', 'ok', `Usuario ${response.user.email} atualizado.`, returnTo);
  } catch (error) {
    rethrowIfRedirectError(error);
    const message = error instanceof Error ? error.message : 'Falha ao atualizar usuario';
    adminRedirect('user-edit', 'error', message, returnTo);
  }
}

export async function deleteUserAction(formData: FormData): Promise<void> {
  const userId = String(formData.get('user_id') ?? '').trim();
  const returnTo = normalizeOptional(formData.get('returnTo')) || '/admin/usuarios';

  if (!userId) {
    redirect(returnTo);
  }

  try {
    await deleteUser(userId);
    revalidatePath('/admin');
    revalidatePath('/admin/usuarios');
    redirect(buildAdminRedirectUrl('user-edit', 'ok', 'Usuario excluido', returnTo));
  } catch (error) {
    rethrowIfRedirectError(error);
    const message = error instanceof Error ? error.message : 'Falha ao excluir usuario';
    redirect(buildAdminRedirectUrl('user-edit', 'error', message, returnTo));
  }
}

export async function revokeUserSessionAdminAction(formData: FormData): Promise<void> {
  const userId = String(formData.get('user_id') ?? '').trim();
  const sessionId = String(formData.get('session_id') ?? '').trim();
  const returnTo = normalizeOptional(formData.get('returnTo'));

  if (!userId || !sessionId) {
    redirect(buildAdminRedirectUrl('user-sessions', 'error', 'Sessao invalida', returnTo));
  }

  try {
    await revokeAdminUserSession(userId, sessionId);
    revalidatePath('/admin');
    revalidatePath('/admin/usuarios');
    revalidatePath('/sessions');
    redirect(buildAdminRedirectUrl('user-sessions', 'ok', 'Sessao revogada', returnTo));
  } catch (error) {
    rethrowIfRedirectError(error);
    const message = error instanceof Error ? error.message : 'Falha ao revogar sessao';
    redirect(buildAdminRedirectUrl('user-sessions', 'error', message, returnTo));
  }
}

export async function rotateNodeSecretAction(formData: FormData): Promise<void> {
  const nodeId = String(formData.get('node_id') ?? '').trim();

  if (!nodeId) {
    redirect('/nodes');
  }

  try {
    await rotateNodeSecret(nodeId);
    revalidatePath(`/nodes/${nodeId}`);
    revalidatePath('/bootstrap');
    redirect(`/nodes/${nodeId}?rekey=1`);
  } catch (error) {
    rethrowIfRedirectError(error);
    const message = error instanceof Error ? error.message : 'Falha ao rotacionar secret';
    redirect(`/nodes/${nodeId}?rekey_error=${encodeURIComponent(message)}`);
  }
}

export type AgentTokenActionResult =
  | { ok: true; token: string; hint: string }
  | { ok: false; error: string };

export async function createAgentTokenAction(formData: FormData): Promise<AgentTokenActionResult> {
  const nodeId = String(formData.get('node_id') ?? '').trim();

  if (!nodeId) {
    return { ok: false, error: 'Selecione um firewall.' };
  }

  try {
    const response = await createAgentToken(nodeId, {
      expires_at: normalizeOptional(formData.get('expires_at')),
    });

    revalidatePath('/admin');
    revalidatePath(`/nodes/${nodeId}`);
    return { ok: true, token: response.token.agent_token, hint: response.token.token_hint };
  } catch (error) {
    rethrowIfRedirectError(error);
    // Não refletir respostas de erro do upstream: podem conter a credencial.
    return { ok: false, error: 'Não foi possível emitir o token. Verifique a sessão e tente novamente.' };
  }
}

export async function revokeAgentTokenAction(formData: FormData): Promise<void> {
  const nodeId = String(formData.get('node_id') ?? '').trim();
  const tokenId = String(formData.get('token_id') ?? '').trim();

  if (!nodeId || !tokenId) {
    redirect('/admin?section=agent-token-list&status=error&message=Token%20invalido');
  }

  try {
    await revokeAgentToken(nodeId, tokenId);
    revalidatePath('/admin');
    revalidatePath(`/nodes/${nodeId}`);
    adminRedirect('agent-token-list', 'ok', 'Token revogado.');
  } catch (error) {
    rethrowIfRedirectError(error);
    const message = error instanceof Error ? error.message : 'Falha ao revogar token';
    adminRedirect('agent-token-list', 'error', message);
  }
}

export async function setNodeMaintenanceAction(formData: FormData): Promise<void> {
  const nodeId = String(formData.get('node_id') ?? '').trim();

  if (!nodeId) {
    redirect('/nodes');
  }

  const maintenanceMode = String(formData.get('maintenance_mode') ?? '') === 'true';

  try {
    await setNodeMaintenance(nodeId, maintenanceMode);
    revalidatePath(`/nodes/${nodeId}`);
    revalidatePath('/nodes');
    revalidatePath('/dashboard');
    redirect(`/nodes/${nodeId}?maintenance=${maintenanceMode ? 'enabled' : 'disabled'}`);
  } catch (error) {
    rethrowIfRedirectError(error);
    const message =
      error instanceof Error ? error.message : 'Falha ao atualizar maintenance mode';
    redirect(`/nodes/${nodeId}?maintenance_error=${encodeURIComponent(message)}`);
  }
}

type DeleteActionFailure = {
  ok: false;
  error: string;
  requiresTechnicianConfirm?: boolean;
};

function deleteFailure(error: unknown, fallback: string): DeleteActionFailure {
  return {
    ok: false,
    error: error instanceof Error ? error.message : fallback,
    requiresTechnicianConfirm: error instanceof ApiError && error.code === 'technician_link',
  };
}

export async function deleteNodeAction(
  nodeId: string,
  confirmLinkedTechnicians = false,
): Promise<DeleteActionFailure | undefined> {
  if (!nodeId?.trim()) {
    redirect('/nodes');
  }
  try {
    await deleteNode(nodeId.trim(), { confirmLinkedTechnicians });
    revalidatePath('/nodes');
    revalidatePath('/dashboard');
    revalidatePath('/admin');
    revalidatePath('/bootstrap');
    redirect('/nodes?deleted=1');
  } catch (error) {
    rethrowIfRedirectError(error);
    return deleteFailure(error, 'Não excluí o host.');
  }
}

export async function deleteNodesBatchAction(
  ids: string[],
  confirmLinkedTechnicians = false,
): Promise<DeleteActionFailure | undefined> {
  const trimmed = ids.filter((id) => id?.trim()).map((id) => id.trim());
  if (trimmed.length === 0) {
    return { ok: false, error: 'Nenhum host selecionado.' };
  }
  try {
    const response = await deleteNodesBatch(trimmed, { confirmLinkedTechnicians });
    revalidatePath('/nodes');
    revalidatePath('/dashboard');
    revalidatePath('/admin');
    revalidatePath('/bootstrap');
    redirect(`/nodes?deleted_batch=${response.deleted_count}`);
  } catch (error) {
    rethrowIfRedirectError(error);
    return deleteFailure(error, 'Não excluí os hosts selecionados.');
  }
}

export async function updateNodeAction(formData: FormData): Promise<void> {
  const nodeId = String(formData.get('node_id') ?? '').trim();

  if (!nodeId) {
    redirect('/nodes');
  }

  const changes: Parameters<typeof updateNode>[1] = {
    display_name: optionalUpdateText(formData, 'display_name'),
    ha_role: optionalUpdateText(formData, 'ha_role'),
  };
  const submittedUrl = formData.get('remote_access_url');
  const originalUrl = formData.get('original_remote_access_url');
  // Submissions from an older form have no original value to compare against.
  if (typeof submittedUrl === 'string') {
    const url = submittedUrl.trim();
    if (typeof originalUrl !== 'string' || url !== originalUrl.trim()) {
      changes.remote_access_url = url;
    }
  }

  try {
    await updateNode(nodeId, changes);
    revalidatePath(`/nodes/${nodeId}`);
    revalidatePath('/nodes');
    revalidatePath('/dashboard');
    redirect(`/nodes/${nodeId}?updated=1`);
  } catch (error) {
    rethrowIfRedirectError(error);
    const message =
      error instanceof Error ? error.message : 'Falha ao atualizar firewall';
    redirect(`/nodes/${nodeId}?update_error=${encodeURIComponent(message)}`);
  }
}

export type NodeOpenAlert = {
  id: string;
  type: string;
  severity: string;
  title: string;
  description: string;
  opened_at: string;
};

export async function getNodeOpenAlertsAction(
  nodeId: string,
): Promise<{ alerts: NodeOpenAlert[] }> {
  const response = await getNodeDetails(nodeId);
  const open = (response.node.recent_alerts ?? []).filter(
    (a) => a.status === 'open',
  );
  return {
    alerts: open.map((a) => ({
      id: a.id,
      type: a.type,
      severity: a.severity,
      title: a.title,
      description: a.description,
      opened_at: a.opened_at,
    })),
  };
}
