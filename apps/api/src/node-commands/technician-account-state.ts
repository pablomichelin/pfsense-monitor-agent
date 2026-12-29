import { NodeCommand, NodeCommandType, Prisma, TechnicianNodeAccountStatus } from '@prisma/client';

const revocations: NodeCommandType[] = [NodeCommandType.local_user_disable, NodeCommandType.local_user_delete];
const accountCommands: NodeCommandType[] = [
  ...revocations, NodeCommandType.local_user_create, NodeCommandType.local_user_set_password,
];

/** Read projection also covers historical revocations whose payload lost account_id. */
export function technicianCommandState(command?: NodeCommand) {
  if (!command || !revocations.includes(command.type)) return {};
  if (['pending', 'picked_up', 'running'].includes(command.status)) {
    return { status: command.type === NodeCommandType.local_user_delete ? 'delete_pending' : 'disable_pending', lastError: null };
  }
  if (command.status === 'succeeded') {
    return {
      status: command.type === NodeCommandType.local_user_delete ? 'removed' : 'disabled',
      lastSyncedAt: command.completedAt, lastError: null,
    };
  }
  return { status: 'failed', lastError: command.errorMessage || `command ${command.status}` };
}

export async function reconcileTechnicianAccount(
  db: Prisma.TransactionClient,
  command: NodeCommand,
  status: 'succeeded' | 'failed',
  errorMessage?: string,
): Promise<void> {
  if (!accountCommands.includes(command.type)) return;
  const successStatus = command.type === NodeCommandType.local_user_delete
    ? TechnicianNodeAccountStatus.removed
    : command.type === NodeCommandType.local_user_disable
      ? TechnicianNodeAccountStatus.disabled : TechnicianNodeAccountStatus.active;
  // lastCommandId is the durable ownership check, including old disable/delete
  // payloads containing only a username. Never overwrite a newer operation.
  await db.technicianNodeAccount.updateMany({
    where: { nodeId: command.nodeId, lastCommandId: command.id },
    data: status === 'succeeded'
      ? { status: successStatus, lastSyncedAt: command.completedAt ?? new Date(), lastError: null }
      : { status: TechnicianNodeAccountStatus.failed, lastError: (errorMessage || 'command failed').trim().slice(0, 500) },
  });
}
