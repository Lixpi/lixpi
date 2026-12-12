import { logAgentTurnTiming } from '@lixpi/agent-runtime/turn-timing'
import {
    AGENT_DISPATCH_RETRY_MS,
    AGENT_DISPATCH_SHARDS,
    NATS_SUBJECTS,
    type ConversationSessionIntent,
} from '@lixpi/constants'
import { warn } from '@lixpi/debug-tools'
import { isTransactionConditionalCheckFailure } from '@lixpi/dynamodb-service'
import {
    type default as NatsService,
} from '@lixpi/nats-service'
import { AccountRequestContext } from '../../services/account-request-context.ts'
import { RunnerAccountIdentity } from '../../services/runner-account-identity.ts'
import { departedFailureWakeTurn } from './conversation-delivery-failures.ts'
import {
    conversationDueKey,
    conversationPartition,
    conversationSessionKeys,
    type ConversationRepository,
    type ConversationDispatch,
    type ConversationDispatchResult,
    type ConversationMeta,
} from './conversation-repository.ts'
import {
    readWorkspaceAgentConfiguration,
    workspaceAgentDispatchPartition,
} from './workspace-agent-configuration.ts'
import { DueSweepScheduler } from './due-sweep-scheduler.ts'

const dispatchStream = 'AGENT_CONVERSATIONS'
const dispatchConsumer = 'api-agent-conversations'

export class ConversationDispatcher {
    private static readonly running = new Set<ConversationDispatcher>()
    private stopped = true
    private consumers: Promise<void>[] = []
    private readonly scheduler = new DueSweepScheduler(
        () => this.publishDue(),
        AGENT_DISPATCH_RETRY_MS,
        error => warn('[ConversationDispatcher] dispatch publication will retry', error),
    )

    constructor(
        private readonly nats: NatsService,
        private readonly repository: ConversationRepository,
        private readonly execute: (job: ConversationDispatch) => Promise<ConversationDispatchResult>,
    ) {}

    // Every API process runs a dispatcher, and a due row is always committed
    // by the process that accepted the request, so waking the local
    // dispatchers is enough. Rows orphaned by a crash are swept on start.
    static scheduled(dueAt: number): void {
        for (const dispatcher of ConversationDispatcher.running)
            dispatcher.scheduler.wake(dueAt)
    }

    async start(): Promise<void> {
        await this.nats.ensureJetStreamStream({
            name: dispatchStream,
            subjects: [NATS_SUBJECTS.CONVERSATION_SUBJECTS.DISPATCH],
            retention: 'workqueue',
            storage: 'file',
            num_replicas: Number(process.env.NATS_STREAM_REPLICAS || 3),
        })
        await this.nats.ensureJetStreamConsumer(
            dispatchStream,
            {
                durable_name: dispatchConsumer,
                ack_policy: 'explicit',
                deliver_policy: 'all',
                filter_subject: NATS_SUBJECTS.CONVERSATION_SUBJECTS.DISPATCH,
                ack_wait: 60_000_000_000,
                max_deliver: -1,
            },
        )
        this.stopped = false
        ConversationDispatcher.running.add(this)
        this.scheduler.start()

        this.consumers = Array.from({ length: 4 }, () => this.consume())
    }

    stop(): void {
        this.stopped = true
        ConversationDispatcher.running.delete(this)
        this.scheduler.stop()
    }

    async drain(): Promise<void> {
        this.stop()
        await Promise.all(this.consumers)
    }

    // Publishes every due row and returns the earliest due time still waiting.
    private async publishDue(): Promise<number | undefined> {
        const sweeps = await Promise.allSettled(
            Array.from({ length: AGENT_DISPATCH_SHARDS }, (_, shard) => this.publishShard(`DISPATCH#${shard}`)),
        )
        let next: number | undefined

        // Wait for all shard work to finish before a failed attempt can retry.
        for (const sweep of sweeps) {
            if (sweep.status === 'rejected')
                throw sweep.reason

            if (
                sweep.value !== undefined
                && (next === undefined || sweep.value < next)
            )
                next = sweep.value
        }

        return next
    }

    private async publishShard(partition: string): Promise<number | undefined> {
        let after: string | undefined

        do {
            const page = await this.repository.query<ConversationDispatch>(
                partition,
                '',
                {
                    after,
                    limit: 50,
                },
            )

            // Sort keys start with the due time, so the first future row ends the shard.
            for (const job of page.items) {
                if (this.stopped)
                    return undefined

                if (job.dueAt > Date.now())
                    return job.dueAt

                // The DynamoDB intent remains until JetStream confirms the
                // durable publish. A crash between these writes duplicates
                // delivery, which the owner lease and receipts absorb.
                await this.nats.publishJetStream(NATS_SUBJECTS.CONVERSATION_SUBJECTS.DISPATCH, job)
                await this.removeDispatched(
                    partition,
                    conversationDueKey(job),
                    job,
                )
            }

            after = page.cursor
        } while (
            after
            && !this.stopped
        )

        return undefined
    }

    private async consume(): Promise<void> {
        while (!this.stopped) {
            try {
                await this.nats.processJetStreamMessages<ConversationDispatch>(
                    dispatchStream,
                    dispatchConsumer,
                    async message => {
                        const job = message.data
                        const key = job.purpose === 'workspace-agent-configuration'
                            ? workspaceAgentDispatchPartition(job)
                            : conversationPartition(job.organizationId, job.conversationAssetId)
                        const stored = await this.repository.read<ConversationDispatch>(key, `DISPATCH#${job.jobId}`)

                        if (!stored)
                            return

                        if (stored.purpose === 'workspace-agent-configuration') {
                            const configuration = await readWorkspaceAgentConfiguration(this.repository, stored)

                            if (configuration?.dispatchJobId !== stored.jobId) {
                                await this.removeDispatched(
                                    key,
                                    `DISPATCH#${stored.jobId}`,
                                    stored,
                                )

                                return
                            }
                        }

                        if (
                            !stored.purpose
                            || stored.purpose === 'session-intent'
                        )
                            logAgentTurnTiming(
                                'dispatch-picked-up',
                                { turnId: stored.turnId },
                                Date.now() - stored.dueAt,
                            )

                        // Ignore message-carried scope after looking up the trusted
                        // accepted command. Only stored API metadata is resumable.
                        try {
                            const execute = async () => {
                                const result = await this.execute(stored)

                                if (result === 'defer')
                                    return { nakDelayMs: 2_000 }

                                if (typeof result === 'object')
                                    return { nakDelayMs: Math.max(1, result.retryAt - Date.now()) }

                                if (!await this.removeDispatched(
                                    key,
                                    `DISPATCH#${stored.jobId}`,
                                    stored,
                                ))
                                    return { nakDelayMs: 2_000 }
                            }

                            if (await this.isTerminalOrRecoveryWork(key, stored)) {
                                const identity = await RunnerAccountIdentity.forStoredSubject(stored.userId)

                                return await RunnerAccountIdentity.run(identity, execute)
                            }

                            return await AccountRequestContext.resumeWork(
                                stored.account,
                                execute,
                                stored.userId,
                            )
                        } catch (error) {
                            if (
                                !(error instanceof Error)
                                || error.message !== 'ACCOUNT_ADMISSION_DENIED'
                            )
                                throw error

                            if (stored.purpose !== 'workspace-agent-configuration')
                                await this.pauseDenied(stored)

                            return { nakDelayMs: 30_000 }
                        }
                    },
                    {
                        maxMessages: 1,
                        expiresMs: 1_000,
                        nakDelayMs: 5_000,
                    },
                )
            } catch (error) {
                warn('[ConversationDispatcher] worker fetch will retry', error)
                await new Promise(resolve => setTimeout(resolve, 1_000))
            }
        }
    }

    private async isTerminalOrRecoveryWork(
        pk: string,
        stored: ConversationDispatch,
    ): Promise<boolean> {
        if (
            stored.purpose === 'session-recovery'
            || stored.purpose === 'attempt-expiry'
            || stored.purpose === 'canvas-document-publication'
        )
            return true

        if (
            stored.purpose !== 'session-intent'
            || stored.intentSeq === undefined
        )
            return false

        const intent = await this.repository.read<ConversationSessionIntent>(
            pk,
            conversationSessionKeys.intent(stored.intentSeq),
        )

        // A failure wake selects and rechecks the recipient's account at
        // dispatch. A report pickup uses the saved assigning account.
        if (
            intent?.kind === 'terminate'
            || intent?.kind === 'clear'
            || intent?.kind === 'wake-delivery-failure'
            || (intent?.kind === 'notify-delegator' && intent.reportSeq !== undefined)
        )
            return true

        if (intent?.kind !== 'deliver-message')
            return false

        const meta = await this.repository.read<ConversationMeta>(pk, 'META')

        return !!meta && !!(await departedFailureWakeTurn(
            this.repository,
            pk,
            meta,
            intent,
        ))
    }

    private async removeDispatched(
        partition: string,
        key: string,
        job: ConversationDispatch,
    ): Promise<boolean> {
        const operation = this.repository.remove(partition, key)

        if (
            job.purpose === 'projection'
            && job.projectionRevision !== undefined
        ) {
            operation.conditionExpression = '#projectionRevision = :projectionRevision'
            operation.expressionAttributeNames = { '#projectionRevision': 'projectionRevision' }
            operation.expressionAttributeValues = { ':projectionRevision': job.projectionRevision }
        }

        if (job.purpose === 'session-intent') {
            operation.conditionExpression = job.deliveryRevision === undefined
                ? 'attribute_not_exists(#deliveryRevision)'
                : '#deliveryRevision = :deliveryRevision'
            operation.expressionAttributeNames = { '#deliveryRevision': 'deliveryRevision' }

            if (job.deliveryRevision !== undefined)
                operation.expressionAttributeValues = { ':deliveryRevision': job.deliveryRevision }
        }

        try {
            await this.repository.commit([operation])

            return true
        } catch (error) {
            if (!isTransactionConditionalCheckFailure(error))
                throw error

            return false
        }
    }

    private async pauseDenied(job: ConversationDispatch): Promise<void> {
        if (
            job.purpose === 'projection'
            || job.purpose === 'session-intent'
        )
            return

        const pk = conversationPartition(job.organizationId, job.conversationAssetId)
        const meta = await this.repository.read<ConversationMeta>(pk, 'META')

        if (
            !meta
            || (meta.leaseExpiresAt ?? 0) > Date.now()
            || meta.queuePaused
        )
            return

        const next: ConversationMeta = {
            ...meta,
            revision: meta.revision + 1,
            queuePaused: true,
            queueRevision: meta.queueRevision + 1,
            ...(meta.run
                && !['completed', 'failed', 'stopped'].includes(meta.run.state)
                ? { run: {
                    ...meta.run,
                    state: 'needs-reauthentication',
                } }
                : {}),
        }
        delete next.leaseOwner
        delete next.leaseExpiresAt

        try {
            await this.repository.commit([this.repository.put(
                pk,
                'META',
                next,
                meta.revision,
            )])
        } catch (error) {
            if (!isTransactionConditionalCheckFailure(error))
                throw error
        }
    }
}
