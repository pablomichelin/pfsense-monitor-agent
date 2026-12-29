import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  JobBatchStatus,
  NodeCommand,
  NodeCommandStatus,
  NodeCommandType,
  Prisma,
  TechnicianNodeAccountStatus,
} from '@prisma/client';
import { isAgentVersionAtLeast } from '../common/agent-version';
import { appConfig } from '../config/app-config';
import { PrismaService } from '../prisma/prisma.service';
import {
  COMMAND_REGISTRY,
  getCommandDefinition,
  getCommandPermission,
} from './command-registry';
import {
  normalizeCommandHistoryLimit,
} from './command-registry.util';
import { reconcileCommandBatchStatus, summarizeCommandBatch, referencedCommandIds } from './command-batch-status';
import { restoreCommandMaintenance } from '../node-commands/command-maintenance';
import { reconcileTechnicianAccount } from '../node-commands/technician-account-state';
import { scrubSensitiveCommandPayload } from '../technicians/technician-accounts.util';

const ACTIVE_STATUSES: NodeCommandStatus[] = [
  NodeCommandStatus.pending,
  NodeCommandStatus.picked_up,
  NodeCommandStatus.running,
];

export type CommandHistoryItem = {
  command_id: string;
  node_id: string;
  type: NodeCommandType;
  status: NodeCommandStatus;
  requested_at: string;
  picked_up_at: string | null;
  running_at: string | null;
  completed_at: string | null;
  expires_at: string;
  cancelled_at: string | null;
  retry_count: number;
  max_retries: number;
  batch_id: string | null;
  error_message: string | null;
  result_json: unknown;
  payload_json: unknown;
  progress: {
    phase: 'queued' | 'pending' | 'picked_up' | 'running' | 'terminal';
    is_active: boolean;
    is_terminal: boolean;
  };
};

@Injectable()
export class CommandOrchestratorService {
  constructor(private readonly prisma: PrismaService) {}

  serializeCommand(command: NodeCommand): CommandHistoryItem {
    const isActive = ACTIVE_STATUSES.includes(command.status);
    const isTerminal = !isActive;

    let phase: CommandHistoryItem['progress']['phase'] = 'terminal';
    if (command.status === NodeCommandStatus.pending) {
      phase =
        command.nextRetryAt && command.nextRetryAt.getTime() > Date.now()
          ? 'queued'
          : 'pending';
    } else if (command.status === NodeCommandStatus.picked_up) {
      phase = 'picked_up';
    } else if (command.status === NodeCommandStatus.running) {
      phase = 'running';
    }

    // Defesa em profundidade: mesmo que a senha ainda nao tenha sido varrida do
    // registro persistido (janela entre enfileirar e o agente confirmar "picked_up"),
    // nunca serializar texto claro em respostas de leitura (historico/lote), que sao
    // acessiveis com permissao mais ampla (firewalls.view) do que a gestao de tecnicos.
    const payloadForResponse = scrubSensitiveCommandPayload(command.payloadJson);

    return {
      command_id: command.id,
      node_id: command.nodeId,
      type: command.type,
      status: command.status,
      requested_at: command.requestedAt.toISOString(),
      picked_up_at: command.pickedUpAt?.toISOString() ?? null,
      running_at: command.runningAt?.toISOString() ?? null,
      completed_at: command.completedAt?.toISOString() ?? null,
      expires_at: command.expiresAt.toISOString(),
      cancelled_at: command.cancelledAt?.toISOString() ?? null,
      retry_count: command.retryCount,
      max_retries: command.maxRetries,
      batch_id: command.batchId,
      error_message: command.errorMessage,
      result_json: command.resultJson,
      payload_json: payloadForResponse,
      progress: {
        phase,
        is_active: isActive,
        is_terminal: isTerminal,
      },
    };
  }

  async listNodeCommandHistory(input: {
    nodeId: string;
    limit?: number;
    type?: NodeCommandType;
  }) {
    const limit = normalizeCommandHistoryLimit(
      input.limit ?? appConfig.commands.historyDefaultLimit,
    );

    const commands = await this.prisma.nodeCommand.findMany({
      where: {
        nodeId: input.nodeId,
        ...(input.type ? { type: input.type } : {}),
      },
      orderBy: {
        requestedAt: 'desc',
      },
      take: limit,
    });

    return {
      generated_at: new Date().toISOString(),
      node_id: input.nodeId,
      items: commands.map((command) => this.serializeCommand(command)),
    };
  }

  async getCommandDetail(nodeId: string, commandId: string) {
    const command = await this.prisma.nodeCommand.findFirst({
      where: {
        id: commandId,
        nodeId,
      },
    });

    if (!command) {
      throw new NotFoundException('command not found');
    }

    return {
      generated_at: new Date().toISOString(),
      command: this.serializeCommand(command),
    };
  }

  async cancelCommand(input: {
    nodeId: string;
    commandId: string;
    cancelledByUserId: string;
    ipAddress?: string;
  }) {
    const command = await this.prisma.nodeCommand.findFirst({
      where: {
        id: input.commandId,
        nodeId: input.nodeId,
      },
    });

    if (!command) {
      throw new NotFoundException('command not found');
    }

    if (!ACTIVE_STATUSES.includes(command.status)) {
      throw new ConflictException('command is not active');
    }

    const now = new Date();
    const definition = getCommandDefinition(command.type);

    await this.prisma.$transaction(async (tx) => {
      // ACK/enqueue/retry use the same order. Compensation may update the node,
      // so acquire it before the terminal command CAS, never after it.
      await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${input.nodeId}::uuid FOR UPDATE`;
      const updated = await tx.nodeCommand.updateMany({
        where: {
          id: command.id,
          status: {
            in: ACTIVE_STATUSES,
          },
        },
        data: {
          status: NodeCommandStatus.cancelled,
          cancelledAt: now,
          cancelledByUserId: input.cancelledByUserId,
          completedAt: now,
        },
      });

      if (updated.count === 0) {
        throw new ConflictException('command state changed');
      }

      const current = (await tx.nodeCommand.findUnique({ where: { id: command.id } }))!;
      await tx.nodeCommand.update({
        where: { id: command.id },
        data: { payloadJson: scrubSensitiveCommandPayload(current.payloadJson) as Prisma.InputJsonValue },
      });

      // Cancelling create/reset has no account transition: preserve its existing
      // contract. Revocations must stop presenting an outstanding removal.
      if (current.type === NodeCommandType.local_user_disable || current.type === NodeCommandType.local_user_delete) {
        await reconcileTechnicianAccount(tx, current, 'failed', 'command cancelled');
      }
      await restoreCommandMaintenance(tx, command, now);

      await tx.auditLog.create({
        data: {
          actorType: 'user',
          actorId: input.cancelledByUserId,
          action: `${definition.auditPrefix}.request_cancelled`,
          targetType: 'node_command',
          targetId: command.id,
          ipAddress: input.ipAddress,
          metadataJson: {
            node_id: input.nodeId,
            command_type: command.type,
            batch_id: command.batchId,
          },
        },
      });
      if (current.batchId) await reconcileCommandBatchStatus(tx, current.batchId);
    });

    return {
      ok: true as const,
      command_id: command.id,
      status: NodeCommandStatus.cancelled,
    };
  }

  async createBatch(input: {
    commandType: NodeCommandType;
    nodeIds: string[];
    requestedByUserId: string;
    label?: string;
    clientId?: string;
    ipAddress?: string;
    payloadByNode?: Record<string, Record<string, unknown>>;
    idempotencyPrefix?: string;
  }) {
    const uniqueNodeIds = [...new Set(input.nodeIds.map((id) => id.trim()))].filter(
      (id) => id.length > 0,
    );

    if (uniqueNodeIds.length === 0) {
      throw new BadRequestException('node_ids must not be empty');
    }

    const definition = getCommandDefinition(input.commandType);

    const batch = await this.prisma.$transaction(async (tx) => {
      const createdBatch = await tx.jobBatch.create({
        data: {
          commandType: input.commandType,
          status: JobBatchStatus.pending,
          requestedByUserId: input.requestedByUserId,
          clientId: input.clientId,
          label: input.label,
          totalCount: uniqueNodeIds.length,
        },
      });

      const results: Array<{
        node_id: string;
        ok: boolean;
        command_id?: string;
        status?: NodeCommandStatus;
        error?: string;
      }> = [];

      for (const nodeId of [...uniqueNodeIds].sort()) {
        try {
          const node = await tx.node.findUnique({
            where: { id: nodeId },
            select: {
              id: true,
              agentVersion: true,
            },
          });

          if (!node) {
            results.push({ node_id: nodeId, ok: false, error: 'node not found' });
            continue;
          }

          if (
            !isAgentVersionAtLeast(node.agentVersion, definition.minAgentVersion)
          ) {
            results.push({
              node_id: nodeId,
              ok: false,
              error: `agent_version below minimum ${definition.minAgentVersion}`,
            });
            continue;
          }

          const payload = definition.validatePayload(
            input.payloadByNode?.[nodeId],
          );

          const idempotencyKey = input.idempotencyPrefix
            ? `${input.idempotencyPrefix}:${nodeId}`
            : `${createdBatch.id}:${nodeId}`;

          const enqueueResult = await this.enqueueCommandInTransaction(tx, {
            nodeId,
            type: input.commandType,
            requestedByUserId: input.requestedByUserId,
            payloadJson: payload as Prisma.InputJsonValue | undefined,
            batchId: createdBatch.id,
            idempotencyKey,
          });

          results.push({
            node_id: nodeId,
            ok: true,
            command_id: enqueueResult.id,
            status: enqueueResult.status,
          });
        } catch (error) {
          results.push({
            node_id: nodeId,
            ok: false,
            error: error instanceof Error ? error.message : 'enqueue failed',
          });
        }
      }

      const enqueuedCount = results.filter((entry) => entry.ok).length;
      const batchStatus =
        enqueuedCount === 0
          ? JobBatchStatus.failed
          : JobBatchStatus.running;

      await tx.jobBatch.update({
        where: { id: createdBatch.id },
        data: {
          status: batchStatus,
          metadataJson: {
            results,
          },
        },
      });

      return {
        batch: createdBatch,
        results,
        enqueuedCount,
      };
    });

    await this.prisma.auditLog.create({
      data: {
        actorType: 'user',
        actorId: input.requestedByUserId,
        action: 'commands.batch.created',
        targetType: 'job_batch',
        targetId: batch.batch.id,
        ipAddress: input.ipAddress,
        metadataJson: {
          command_type: input.commandType,
          total_count: uniqueNodeIds.length,
          enqueued_count: batch.enqueuedCount,
          label: input.label ?? null,
        },
      },
    });

    return this.getBatchStatus(batch.batch.id);
  }

  async getBatchStatus(batchId: string) {
    const batch = await this.prisma.jobBatch.findUnique({
      where: { id: batchId },
      include: {
        commands: {
          orderBy: { requestedAt: 'asc' },
        },
      },
    });

    if (!batch) {
      throw new NotFoundException('batch not found');
    }

    const ids = referencedCommandIds(batch.metadataJson);
    if (ids.length) {
      batch.commands = await this.prisma.nodeCommand.findMany({
        where: { OR: [{ batchId }, { id: { in: ids } }] },
        orderBy: { requestedAt: 'asc' },
      });
    }
    const batchIsOpen = batch.status === JobBatchStatus.pending || batch.status === JobBatchStatus.running;
    const hasActiveRetry = batch.status === JobBatchStatus.failed && batch.commands.some(
      (command) => command.retryCount > 0 && ACTIVE_STATUSES.includes(command.status),
    );
    const observedSummary = batchIsOpen || hasActiveRetry || ids.length > 0 ? summarizeCommandBatch(batch.commands) : null;
    const projectedSummary = observedSummary && (ids.length > 0 || hasActiveRetry || observedSummary.status !== JobBatchStatus.running)
      ? observedSummary
      : null;
    const summary = projectedSummary ?? batch;
    let completedAt = batch.completedAt;
    if (projectedSummary) {
      completedAt = projectedSummary.status === JobBatchStatus.running ? null : batch.commands.reduce<Date | null>(
        (latest, command) => {
          const recordedAt = command.completedAt;
          return recordedAt && (!latest || recordedAt > latest) ? recordedAt : latest;
        },
        null,
      );
    }

    return {
      generated_at: new Date().toISOString(),
      batch: {
        batch_id: batch.id,
        command_type: batch.commandType,
        status: summary.status,
        label: batch.label,
        requested_at: batch.requestedAt.toISOString(),
        completed_at: completedAt?.toISOString() ?? null,
        total_count: batch.totalCount,
        succeeded_count: summary.succeededCount,
        failed_count: summary.failedCount,
        cancelled_count: summary.cancelledCount,
        expired_count: summary.expiredCount,
      },
      nodes: batch.commands.map((command) => ({
        node_id: command.nodeId,
        command_id: command.id,
        status: command.status,
        error_message: command.errorMessage,
        progress: this.serializeCommand(command).progress,
      })),
    };
  }

  async reconcileBatchStatus(batchId: string): Promise<void> {
    await this.prisma.$transaction((tx) => reconcileCommandBatchStatus(tx, batchId));
  }

  async enqueueCommand(input: {
    nodeId: string;
    type: NodeCommandType;
    requestedByUserId?: string;
    payloadJson?: Prisma.InputJsonValue;
    batchId?: string;
    idempotencyKey?: string;
  }, tx?: Prisma.TransactionClient): Promise<NodeCommand> {
    if (tx) {
      // A caller-supplied transaction (backup follow-up) owns its account CAS.
      return this.enqueueCommandInTransaction(tx, input, false);
    }
    return this.prisma.$transaction((tx) =>
      this.enqueueCommandInTransaction(tx, input),
    );
  }

  private async enqueueCommandInTransaction(
    tx: Prisma.TransactionClient,
    input: {
      nodeId: string;
      type: NodeCommandType;
      requestedByUserId?: string;
      payloadJson?: Prisma.InputJsonValue;
      batchId?: string;
      idempotencyKey?: string;
    },
    linkAccount = true,
  ): Promise<NodeCommand> {
    await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${input.nodeId}::uuid FOR UPDATE`;
    const definition = getCommandDefinition(input.type);
    const normalizedPayload = definition.validatePayload(input.payloadJson);
    const raw = input.payloadJson as Record<string, unknown> | undefined;
    const technicianId = normalizedPayload?.technician_id;
    const writesAccount = input.type === NodeCommandType.local_user_create ||
      input.type === NodeCommandType.local_user_set_password;
    if (linkAccount && writesAccount && typeof technicianId === 'string' && normalizedPayload?.account_id) {
      const existing = await tx.technicianNodeAccount.findUnique({
        where: { technicianId_nodeId: { technicianId, nodeId: input.nodeId } },
      });
      if (existing) normalizedPayload.account_id = existing.id;
    }

    const carriesPassword =
      input.type === NodeCommandType.local_user_create ||
      input.type === NodeCommandType.local_user_set_password ||
      normalizedPayload?.follow_up_technician_provision != null;
    if (input.idempotencyKey && !carriesPassword) {
      const existing = await tx.nodeCommand.findFirst({
        where: {
          nodeId: input.nodeId,
          type: input.type,
          idempotencyKey: input.idempotencyKey,
          status: {
            in: ACTIVE_STATUSES,
          },
        },
      });

      if (existing) {
        return existing;
      }
    }

    if (definition.maxConcurrentPerNode > 0) {
      const activeOnNode = await tx.nodeCommand.count({
        where: {
          nodeId: input.nodeId,
          type: input.type,
          status: {
            in: ACTIVE_STATUSES,
          },
        },
      });

      if (activeOnNode >= definition.maxConcurrentPerNode) {
        throw new ConflictException(
          `active ${input.type} command already exists for node`,
        );
      }
    }

    const now = new Date();
    const expiresAt = new Date(
      now.getTime() + definition.expireMinutes * 60_000,
    );

    let nextRetryAt: Date | null = null;
    if (
      appConfig.commands.workerEnabled &&
      definition.maxConcurrentGlobal > 0
    ) {
      const activeGlobal = await tx.nodeCommand.count({
        where: {
          type: input.type,
          status: {
            in: ACTIVE_STATUSES,
          },
          expiresAt: { gt: now },
          OR: [
            { status: { in: [NodeCommandStatus.picked_up, NodeCommandStatus.running] } },
            // A capacity delay on a first attempt preserves its place in the queue.
            { status: NodeCommandStatus.pending, retryCount: 0 },
            { nextRetryAt: null },
            { nextRetryAt: { lte: now } },
          ],
        },
      });

      if (activeGlobal >= definition.maxConcurrentGlobal) {
        nextRetryAt = new Date(now.getTime() + 30_000);
      }
    }

    const command = await tx.nodeCommand.create({
      data: {
        nodeId: input.nodeId,
        type: input.type,
        status: NodeCommandStatus.pending,
        requestedByUserId: input.requestedByUserId,
        payloadJson: normalizedPayload as Prisma.InputJsonValue | undefined,
        expiresAt,
        batchId: input.batchId,
        idempotencyKey: carriesPassword ? undefined : input.idempotencyKey,
        maxRetries: definition.maxRetries,
        nextRetryAt,
      },
    });
    if (linkAccount && writesAccount && typeof technicianId === 'string' && typeof normalizedPayload?.account_id === 'string') {
      const status = input.type === NodeCommandType.local_user_create
        ? TechnicianNodeAccountStatus.pending_create : TechnicianNodeAccountStatus.password_reset_pending;
      await tx.technicianNodeAccount.upsert({
        where: { technicianId_nodeId: { technicianId, nodeId: input.nodeId } },
        create: {
          id: normalizedPayload.account_id, technicianId, nodeId: input.nodeId,
          pfsenseUsername: String(normalizedPayload.pfsense_username),
          privilegeProfile: String(normalizedPayload.privilege_profile ?? 'admin_full'),
          status, lastCommandId: command.id,
        },
        update: {
          pfsenseUsername: String(normalizedPayload.pfsense_username),
          ...(typeof normalizedPayload.privilege_profile === 'string'
            ? { privilegeProfile: normalizedPayload.privilege_profile } : {}),
          status, lastCommandId: command.id, lastError: null,
        },
      });
    } else if (linkAccount && (input.type === NodeCommandType.local_user_disable || input.type === NodeCommandType.local_user_delete)) {
      // Keep the last confirmed state until a result arrives. Old payloads omit
      // account_id; the username/node pair still identifies their account.
      await tx.technicianNodeAccount.updateMany({
        where: { nodeId: input.nodeId, pfsenseUsername: String(normalizedPayload?.pfsense_username),
          ...(typeof raw?.account_id === 'string' ? { id: raw.account_id } : {}) },
        data: { lastCommandId: command.id, lastError: null },
      });
    }
    return command;
  }

  getRegistrySummary() {
    return {
      generated_at: new Date().toISOString(),
      worker_enabled: appConfig.commands.workerEnabled,
      types: Object.entries(COMMAND_REGISTRY).map(([type, definition]) => ({
        type,
        permission: getCommandPermission(type as NodeCommandType),
        min_agent_version: definition.minAgentVersion,
        expire_minutes: definition.expireMinutes,
        max_retries: definition.maxRetries,
        max_concurrent_per_node: definition.maxConcurrentPerNode,
        max_concurrent_global: definition.maxConcurrentGlobal,
      })),
    };
  }
}
