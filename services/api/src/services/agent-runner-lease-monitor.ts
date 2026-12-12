import {
    AGENT_OWNER_LEASE_MS,
    isCustomerRunnerBillingAttribution,
    type ConversationParticipant,
    type ConversationParticipantExecution,
} from '@lixpi/constants'
import {
    type default as NatsService,
} from '@lixpi/nats-service'
import {
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
    conversationPartition,
    conversationSessionKeys,
    isConversationGenerationOpen,
    isConversationParticipantTreeOpen,
    type ConversationRepository,
    type ConversationMeta,
} from '../llm/agent/conversation-repository.ts'
import {
    type ConversationAdapters,
} from '../llm/agent/conversation-adapters.ts'
import { ConversationModelRouting } from '../llm/agent/conversation-model-routing.ts'
import { AccountRequestContext } from './account-request-context.ts'
import { getAgentRunnerCustomerId } from './account-orchestration-options.ts'
import { RunnerAccountIdentity } from './runner-account-identity.ts'
import {
    runnerSignInAllows,
    type BoundRunnerParticipant,
} from './agent-runner-bindings.ts'
import {
    type AgentRunnerDirectory,
} from './agent-runner-directory.ts'

export type AgentRunnerObservation = (
    binding: BoundRunnerParticipant,
    state: 'missing' | 'recovered',
) => Promise<void>

export class AgentRunnerLeaseMonitor {
    private timer?: ReturnType<typeof setTimeout>
    private running = false

    constructor(
        private readonly directory:Pick<AgentRunnerDirectory, 'enabled' | 'enrollment' | 'enrollments'>,
        private readonly repo:ConversationRepository,
        private readonly transport:Pick<NatsService,'request'>,
        private readonly adapters:Pick<ConversationAdapters, 'authorize'> & Partial<Pick<ConversationAdapters, 'modelProfile'>>,
        private readonly observe:AgentRunnerObservation,
    ) {}

    start():void {
        if (
            this.running
            || !this.directory.enabled
        )
            return

        this.running = true
        void this.tick()
    }

    stop():void {
        this.running = false
        clearTimeout(this.timer)
    }

    private async tick():Promise<void> {
        try {
            for (const runner of this.directory.enrollments) {
                let cursor:string|undefined

                do {
                    const page = await this.repo.query<BoundRunnerParticipant>(
                        `RUNNER_INSTANCES#${runner.runnerId}`,
                        'INSTANCE#',
                        { after: cursor },
                    )

                    for (const binding of page.items) {
                        if (!this.running)
                            return

                        if (binding.leaseExpiresAt < Date.now() + AGENT_OWNER_LEASE_MS * 0.7)
                            await this.check(binding)
                    }

                    cursor = page.cursor
                } while (
                    cursor
                    && this.running
                )
            }
        } catch {
            // The durable index is read again on the next sweep.
        } finally {
            if (this.running) {
                this.timer = setTimeout(
                    () => void this.tick(),
                    Math.floor(AGENT_OWNER_LEASE_MS / 4),
                )
                this.timer.unref()
            }
        }
    }

    async check(binding:BoundRunnerParticipant):Promise<void> {
        const pk = conversationPartition(binding.organizationId, binding.conversationAssetId)
        const key = `PARTICIPANT_BINDING#${binding.sessionGeneration}#${binding.participantId}`
        const [meta, current, participant] = await Promise.all([
            this.repo.read<ConversationMeta>(pk, 'META'),this.repo.read<BoundRunnerParticipant>(pk, key),
            this.repo.read<ConversationParticipant>(
                pk,
                conversationSessionKeys.participant(binding.participantId),
            ),
        ])
        const enrollment = this.directory.enrollment(binding.runnerId)

        if (
            !meta
            || !current
            || !isCustomerRunnerBillingAttribution(current.billing)
            || !participant
            || current.instanceId !== binding.instanceId
            || current.runnerId !== binding.runnerId
            || meta.organizationId !== binding.organizationId
            || meta.workspaceId !== binding.workspaceId
            || !isConversationGenerationOpen(meta, binding.sessionGeneration)
            || current.organizationId !== binding.organizationId
            || current.workspaceId !== binding.workspaceId
            || current.conversationAssetId !== binding.conversationAssetId
            || current.sessionGeneration !== binding.sessionGeneration
            || current.participantId !== binding.participantId
            || participant.sessionGeneration !== binding.sessionGeneration
            || ['terminated', 'terminating'].includes(participant.state)
            || !enrollment
            || !enrollment.profileIds.includes(current.profileId)
            || (enrollment.location === 'customer' && enrollment.customerId !== current.customerId)
        )
            return

        if (!(await isConversationParticipantTreeOpen(
            this.repo,
            pk,
            meta,
            current.participantId,
        )))
            return

        const execution = await this.repo.read<ConversationParticipantExecution>(
            pk,
            conversationSessionKeys.execution(binding.participantId),
        )

        if (
            execution?.sessionGeneration === binding.sessionGeneration
            && execution.activeAttemptId
            && execution.heartbeatIntervalMs !== undefined
            && (execution.leaseExpiresAt ?? 0) <= Date.now()
        ) {
            await this.observe(current, 'missing')

            return
        }

        let renewed: BoundRunnerParticipant | undefined

        try {
            await AccountRequestContext.resumeWork(
                current.account,
                async () => {
                    const access = await this.adapters.authorize(
                        current.workspaceId,
                        current.userId,
                        true,
                    )

                    if (
                        access.organizationId !== current.organizationId
                        || access.userId !== current.userId
                        || access.workspaceId !== current.workspaceId
                    )
                        return

                    const identity = RunnerAccountIdentity.current(current.userId)
                        ?? access.runnerIdentity
                        ?? access.account

                    if (
                        identity?.subject !== current.userId
                        || getAgentRunnerCustomerId(identity.identityKey) !== current.customerId
                        || !runnerSignInAllows(
                            current,
                            current.userId,
                            identity,
                        )
                    )
                        return

                    const expiresAt = Math.min(Date.now() + AGENT_OWNER_LEASE_MS, access.account?.tokenExpiresAt ?? Infinity)

                    if (expiresAt <= Date.now())
                        return

                    const target = {
                        customerId:current.customerId,
                        organizationId:current.organizationId,
                        workspaceId:current.workspaceId,
                        conversationId:current.conversationAssetId,
                        sessionGeneration:current.sessionGeneration,
                        participantId:current.participantId,
                        instanceId:current.instanceId,
                    }
                    const reply = await this.transport.request<object,{
                        ok:boolean
                        instance?:typeof target & {
                            availability:string
                            leaseExpiresAt:number
                            nativeBinding?:{modelId:string}
                        }
                    }>(
                        `conversation.runner.${Buffer.from(binding.runnerId).toString('hex')}.control`,
                        {
                            kind:'renew',
                            target,
                            leaseExpiresAt:expiresAt,
                        },
                    )
                    const native = reply?.instance

                    if (
                        !reply?.ok
                        || !native
                        || !Object.entries(target).every(([field,value]) => native[field as keyof typeof native] === value)
                        || native.availability !== 'ready'
                        || !Number.isSafeInteger(native.leaseExpiresAt)
                        || native.leaseExpiresAt < expiresAt
                    )
                        return

                    const modelId = native.nativeBinding?.modelId

                    if (!modelId)
                        return

                    const routing = await ConversationModelRouting.load(meta, this.adapters.modelProfile)
                    const tier = participant.harness === 'custom'
                        ? routing.custom(current.runnerId, current.profileId)
                        : routing.native(modelId, participant.harness)
                    const {
                        modelClass:_previous,
                        ...base
                    } = current
                    const next = {
                        ...base,
                        modelId,
                        harness: participant.harness,
                        leaseExpiresAt:expiresAt,
                        ...(tier && {modelClass:tier}),
                    }
                    const update = (
                        partition:string,
                        sortKey:string,
                    ):TransactOperation => ({
                        type:'put',
                        tableName:this.repo.tableName,
                        item:{
                            ...next,
                            pk:partition,
                            sk:sortKey,
                        },
                        conditionExpression:'#id = :id AND #end = :end',
                        expressionAttributeNames:{
                            '#id':'instanceId',
                            '#end':'leaseExpiresAt',
                        },
                        expressionAttributeValues:{
                            ':id':binding.instanceId,
                            ':end':current.leaseExpiresAt,
                        },
                    })
                    await this.repo.commit([...access.fences,{
                        type:'check',
                        tableName:this.repo.tableName,
                        key:{
                            pk,
                            sk:'META',
                        },
                        conditionExpression:'#rev = :rev',
                        expressionAttributeNames:{'#rev':'revision'},
                        expressionAttributeValues:{':rev':meta.revision},
                    },
                        update(pk, key), update(`RUNNER_INSTANCES#${binding.runnerId}`, `INSTANCE#${binding.instanceId}`)])
                    renewed = next
                },
                current.userId,
            )
        } catch {
            // An RPC or storage error leaves the old expiry in force.
        }

        if (
            renewed
            && participant.state === 'disconnected'
        )
            await this.observe(renewed, 'recovered')
        else if (!renewed) {
            const latest = await this.repo.read<BoundRunnerParticipant>(pk, key)

            if (
                latest?.instanceId === current.instanceId
                && latest.leaseExpiresAt <= Date.now()
            )
                await this.observe(latest, 'missing')
        }
    }
}
