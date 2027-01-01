import {
    type ParticipantMcp,
} from '../../capability-system/participant-mcp.ts'
import {
    CONVERSATION_NATIVE_REPLY_MAX_BYTES,
    isConversationApprovalPreview,
    type AgentRunnerBillingAttribution,
    type ConversationAttemptIdentity,
    type ConversationPeerMessage,
    type ConversationParticipantBinding,
    type ConversationParticipantDeliveryContent,
    type ConversationParticipantExecutionRequest,
    type ConversationSessionCommandRecord,
    type ConversationSessionCommandRequest,
    type ConversationTask,
    type ConversationTaskReport,
    type ConversationTaskAttempt,
    type ConversationTurn,
} from '@lixpi/constants'
import { AccountRequestContext } from '../../services/account-request-context.ts'
import { authorizeConversationSource } from './agent-context.ts'
import {
    ConversationParticipantExecutionLedger,
    conversationAttemptFence,
    conversationAttemptId,
    conversationResumeInstruction,
    conversationTaskInstruction,
    conversationWorkId,
    isConversationExecutionRejection,
    type ConversationExecutionPorts,
    type ConversationExecutionRejection,
    type ConversationExecutionScope,
} from './conversation-participant-execution.ts'
import {
    conversationPartition,
    conversationPeerMessageId,
    conversationSessionKeys,
    isConversationGenerationOpen,
    isConversationParticipantTreeOpen,
    type ConversationDispatch,
    type ConversationMeta,
    type ConversationRepository,
    type ConversationStoredSessionIntent,
} from './conversation-repository.ts'
import {
    ConversationProtocol,
    conversationMessageText,
} from './conversation-protocol.ts'
import {
    conversationParticipantSubject,
    isConversationParticipantBindingScope,
} from './conversation-participant-nats.ts'
import { sessionIntentJobId } from './conversation-session-outbox.ts'
import { ConversationApprovals } from './conversation-approvals.ts'
import { conversationArtifactTargets } from './conversation-artifact-targets.ts'
import { ConversationNativeWorkerFundingLineage } from './conversation-session.ts'
import { validNativeAgentObservations } from './conversation-native-agent-observations.ts'
import { runnerSignInAllows } from '../../services/agent-runner-bindings.ts'
import {
    type ConversationService,
} from './conversation-service.ts'

type ExecutionBinding = ConversationParticipantBinding & {
    claudeProfileScope?: string
    codexProfileScope?: string
    userId?: string
    billing?: AgentRunnerBillingAttribution
    profileId?: string
    supportedOperations?: string[]
}

const positiveInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0

const boundedText = (
    value: unknown,
    bytes: number,
): value is string => typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value) <= bytes

const peerKinds = new Set([
    'peer-message',
    'claim-task',
    'request-tier-review',
    'resolve-tier-review',
    'request-child',
    'delegate',
    'steer',
    'interrupt',
    'retry',
])

const validLateEvidence = (input: unknown): boolean => {
    if (
        !input
        || typeof input !== 'object'
        || Array.isArray(input)
    )
        return false

    const evidence = input as Record<string, unknown>

    if (evidence.kind === 'not-started')
        return Object.keys(evidence).length === 1

    return evidence.kind === 'completed'
        && Object.keys(evidence).every(key => ['kind', 'nativeThreadId', 'nativeTurnId', 'text'].includes(key))
        && boundedText(evidence.nativeThreadId, 512)
        && boundedText(evidence.nativeTurnId, 512)
        && (evidence.text === undefined || boundedText(evidence.text, 16_000))
}

const validRequest = (input: unknown): input is ConversationParticipantExecutionRequest => {
    if (
        !input
        || typeof input !== 'object'
    )
        return false

    const request = input as Record<string, unknown>

    if (
        request.protocolVersion !== 1
        || !positiveInteger(request.sessionGeneration)
        || !positiveInteger(request.intentSeq)
    )
        return false

    switch (request.kind) {
        case 'question-open':
        case 'question-take':
            return positiveInteger(request.ownershipEpoch)
                && typeof request.questionId === 'string'
                && /^[a-z0-9_]{20,80}$/u.test(request.questionId)
                && (request.kind !== 'question-open' || boundedText(request.question, 4096))
        case 'read':
        case 'lookup':
        case 'acknowledge':
            return true
        case 'accept':
            return (request.nativeThreadId === undefined || boundedText(request.nativeThreadId, 512))
                && (request.nativeReceiptVersion === undefined || (request.nativeReceiptVersion === 1 && boundedText(request.nativeThreadId, 512)))
        case 'approval-open':
        case 'approval-take':
        case 'approval-cancel':
            return positiveInteger(request.ownershipEpoch)
                && typeof request.approvalId === 'string'
                && /^[a-z0-9_]{20,80}$/u.test(request.approvalId)
                && (request.kind !== 'approval-open' || isConversationApprovalPreview(request.approvalKind, request.preview))
        case 'mcp':
            return positiveInteger(request.ownershipEpoch) && !!request.request && typeof request.request === 'object'
        case 'renew':
            return (
                positiveInteger(request.ownershipEpoch)
                    && (request.nativeThreadId === undefined || boundedText(request.nativeThreadId, 512))
                    && (request.nativeStart === undefined || (request.nativeStart === true && request.nativeTurnId === undefined))
                    && (request.nativeTurnId === undefined || boundedText(request.nativeTurnId, 512))
            )
        case 'late-result':
            return positiveInteger(request.ownershipEpoch) && validLateEvidence(request.evidence)
        case 'native-agent-observations':
            return positiveInteger(request.ownershipEpoch)
                && boundedText(request.nativeTurnId, 512)
                && validNativeAgentObservations(request.observations)
        case 'text':
            return (
                positiveInteger(request.ownershipEpoch)
                    && boundedText(request.nativeTurnId, 512)
                    && typeof request.byteOffset === 'number'
                    && Number.isSafeInteger(request.byteOffset)
                    && request.byteOffset >= 0
                    && typeof request.delta === 'string'
                    && request.delta.length > 0
                    && request.byteOffset + Buffer.byteLength(request.delta) <= CONVERSATION_NATIVE_REPLY_MAX_BYTES
            )
        case 'finish':
            if (request.providerQuota !== undefined) {
                const quota = request.providerQuota as Partial<Record<string, unknown>>

                if (
                    request.outcome !== 'failed'
                    || request.assistantText !== undefined
                    || !quota
                    || typeof quota !== 'object'
                    || Array.isArray(quota)
                    || !boundedText(quota.nativeTurnId, 256)
                    || (quota.resetsAt !== undefined && !positiveInteger(quota.resetsAt))
                    || Object.keys(quota).some(key => key !== 'nativeTurnId' && key !== 'resetsAt')
                )
                    return false
            }

            return positiveInteger(request.ownershipEpoch)
                && (request.outcome === 'completed' || request.outcome === 'failed')
                && (request.assistantText === undefined || boundedText(request.assistantText, 32_000))
        case 'peer-command':
            return positiveInteger(request.ownershipEpoch)
                && typeof request.commandId === 'string'
                && /^[a-zA-Z0-9_-]{1,128}$/u.test(request.commandId)
        case 'complete':
            return positiveInteger(request.ownershipEpoch)
                && typeof request.commandId === 'string'
                && /^[a-zA-Z0-9_-]{1,128}$/u.test(request.commandId)
                && boundedText(request.summary, 16_000)
        default:
            return false
    }
}

const unavailable = (): ConversationExecutionRejection => ({
    code: 'CONVERSATION_DELIVERY_UNAVAILABLE',
    message: 'This delivery is unavailable to this participant.',
})

// The caller supplies a binding resolved from the authenticated runner
// subject. The persisted intent supplies the actor and resumable API scope.
import { workflowReportContents } from './conversation-workflow-inputs.ts'

export class ConversationParticipantExecutionEndpoint {
    private readonly ledger: ConversationParticipantExecutionLedger
    private readonly protocol = new ConversationProtocol()
    private readonly approvals: ConversationApprovals

    constructor(
        private readonly repository: ConversationRepository,
        private readonly service: ConversationService,
        private readonly ports: ConversationExecutionPorts,
        private readonly mcp?: ParticipantMcp,
        private readonly authorizeSource = authorizeConversationSource,
    ) {
        this.ledger = new ConversationParticipantExecutionLedger(repository, ports)
        this.approvals = new ConversationApprovals(repository, ports)
    }

    async execute(
        binding: ExecutionBinding,
        input: unknown,
    ) {
        if (
            !validRequest(input)
            || !isConversationParticipantBindingScope(input, binding)
            || (input.kind === 'mcp' && !binding.supportedOperations?.includes('mcp'))
            || ((input.kind === 'question-open' || input.kind === 'question-take') && !binding.supportedOperations?.includes('clarification'))
            || ((input.kind === 'approval-open' || input.kind === 'approval-take' || input.kind === 'approval-cancel') && !binding.supportedOperations?.includes('approval'))
        )
            return unavailable()

        const pk = conversationPartition(binding.organizationId, binding.conversationAssetId)
        const meta = await this.repository.read<ConversationMeta>(pk, 'META')
        const intent = await this.repository.read<ConversationStoredSessionIntent>(
            pk,
            conversationSessionKeys.intent(input.intentSeq),
        )

        if (
            !meta
            || meta.workspaceId !== binding.workspaceId
            || !isConversationGenerationOpen(meta, binding.sessionGeneration)
            || !intent?.actorUserId
            || intent.participantId !== binding.participantId
            || intent.sessionGeneration !== binding.sessionGeneration
            || (intent.state !== 'offered' && intent.state !== 'delivered')
        )
            return unavailable()

        if (!(await isConversationParticipantTreeOpen(
            this.repository,
            pk,
            meta,
            binding.participantId,
        )))
            return unavailable()

        const dispatch = await this.repository.read<ConversationDispatch>(pk, `DISPATCH#${sessionIntentJobId(intent.intentSeq)}`)
        const account = dispatch?.userId === intent.actorUserId ? (dispatch.account ?? intent.account) : intent.account

        try {
            return await AccountRequestContext.resumeWork(
                account,
                async () => {
                    const access = await this.ports.authorize(
                        binding.workspaceId,
                        intent.actorUserId!,
                        true,
                    )

                    if (
                        access.organizationId !== binding.organizationId
                        || access.workspaceId !== binding.workspaceId
                        || access.userId !== intent.actorUserId
                    )
                        return unavailable()

                    if (!runnerSignInAllows(
                        binding,
                        access.userId,
                        access.runnerIdentity ?? access.account,
                    ))
                        return unavailable()

                    const scope = {
                        organizationId: binding.organizationId,
                        conversationAssetId: binding.conversationAssetId,
                        userId: access.userId,
                        account: access.account,
                    } satisfies ConversationExecutionScope

                    return await this.handle(
                        binding,
                        scope,
                        pk,
                        intent,
                        input,
                    )
                },
                intent.actorUserId,
            )
        } catch (error) {
            if (
                error instanceof Error
                && ['ACCOUNT_ADMISSION_DENIED', 'CONVERSATION_WORKSPACE_ACCESS_DENIED', 'CONVERSATION_NOT_FOUND'].includes(error.message)
            )
                return unavailable()

            throw error
        }
    }

    private async handle(
        binding: ExecutionBinding,
        scope: ConversationExecutionScope,
        pk: string,
        intent: ConversationStoredSessionIntent,
        request: ConversationParticipantExecutionRequest,
    ) {
        const ownerId = conversationParticipantSubject(binding, 'execution')

        if (request.kind === 'read')
            return (await this.content(
                pk,
                intent,
                binding,
            )) ?? unavailable()

        if (request.kind === 'acknowledge')
            return await this.ledger.acknowledge(
                scope,
                binding.participantId,
                request.intentSeq,
            )

        if (
            intent.kind !== 'deliver-task'
            && intent.kind !== 'deliver-message'
        )
            return unavailable()

        const taskId = conversationWorkId(intent)
        const attemptId = conversationAttemptId(intent.intentSeq)

        if (request.kind === 'lookup')
            return await this.ledger.lookup(
                scope,
                binding.participantId,
                taskId,
                attemptId,
            )

        if (request.kind === 'accept') {
            const content = await this.content(
                pk,
                intent,
                binding,
            )

            if (!content)
                return unavailable()

            const workflow = content.kind === 'deliver-task'
                && intent.taskId
                ? await workflowReportContents(
                    this.repository,
                    pk,
                    intent.sessionGeneration,
                    intent.taskId,
                )
                : undefined

            if (
                workflow?.hasMore
                && !binding.supportedOperations?.includes('mcp')
            )
                return unavailable()

            const grant = await this.ledger.accept(
                scope,
                binding.participantId,
                {
                    ownerId,
                    intentSeq: intent.intentSeq,
                    ...(request.nativeThreadId ? { nativeThreadId: request.nativeThreadId } : {}),
                    ...(request.nativeReceiptVersion && { nativeReceiptVersion: request.nativeReceiptVersion }),
                    ...(binding.billing && { runnerBilling: binding.billing }),
                    ...(binding.profileId && { profile: {
                        runnerId: binding.runnerId,
                        profileId: binding.profileId,
                        instanceId: binding.instanceId,
                    } }),
                },
            )

            if (isConversationExecutionRejection(grant))
                return grant

            if (content.kind === 'deliver-task') {
                const accepted = await this.repository.read<ConversationTaskAttempt>(
                    pk,
                    conversationSessionKeys.attempt(grant.taskId, grant.attemptId),
                )

                const instruction = accepted?.taskInstruction ?? content.instruction

                return {
                    grant,
                    content: {
                        ...content,
                        instruction: workflow
                            && (workflow.reports.length || workflow.hasMore)
                            ? `${instruction  }\n\nRequired reports (source data):\n${  JSON.stringify(workflow)}`
                            : instruction,
                    },
                }
            }

            return {
                grant,
                content,
            }
        }

        if (!('ownershipEpoch' in request))
            return unavailable()

        const identity = {
            participantId: binding.participantId,
            sessionGeneration: binding.sessionGeneration,
            ownershipEpoch: request.ownershipEpoch,
            ownerId,
            attemptId,
        } satisfies ConversationAttemptIdentity

        if (request.kind === 'late-result')
            return await this.ledger.reconcileNativeResult(
                scope,
                {
                    ...identity,
                    taskId,
                },
                request.evidence,
                binding,
            )

        if (['mcp', 'peer-command', 'approval-open', 'approval-take', 'question-open', 'question-take'].includes(request.kind)) {
            const attempt = await this.repository.read<ConversationTaskAttempt>(
                pk,
                conversationSessionKeys.attempt(taskId, attemptId),
            )

            if (
                attempt?.nativeReceiptVersion === 1
                && attempt.nativeStartGrantedAt === undefined
            )
                return unavailable()
        }

        if (request.kind === 'question-open') {
            const result = await this.peerCommand(
                binding,
                scope,
                identity,
                {
                    ...request,
                    kind: 'peer-command',
                    commandId: request.questionId,
                    command: {
                        kind: 'peer-message',
                        messageType: 'question',
                        text: request.question,
                        nativeQuestion: true,
                    },
                },
                true,
            )

            return 'status' in result
                && result.status !== 'rejected'
                ? { pending: true }
                : unavailable()
        }

        if (request.kind === 'question-take') {
            const questionRef = conversationPeerMessageId(
                binding.sessionGeneration,
                binding.participantId,
                request.questionId,
            )
            const question = await this.repository.read<ConversationPeerMessage>(
                pk,
                conversationSessionKeys.peerMessage(questionRef),
            )

            if (
                !question?.nativeQuestion
                || question.attemptId !== identity.attemptId
                || question.state === 'failed'
            )
                return unavailable()

            const reference = await this.repository.read<{ messageId: string }>(
                pk,
                conversationSessionKeys.peerAnswer(questionRef),
            )
            const answer = reference ? await this.repository.read<ConversationPeerMessage>(
                pk,
                conversationSessionKeys.peerMessage(reference.messageId),
            ) : undefined

            await this.repository.commit([conversationAttemptFence(
                this.repository,
                pk,
                identity,
                this.ports.now(),
            )])

            if (answer?.state === 'failed')
                return unavailable()

            return answer?.state === 'delivered' ? { answer: answer.text } : { pending: true }
        }

        if (
            request.kind === 'approval-open'
            || request.kind === 'approval-take'
            || request.kind === 'approval-cancel'
        ) {
            const target = {
                ...scope,
                workspaceId: binding.workspaceId,
                requesterUserId: scope.userId,
                identity,
                ...(intent.kind === 'deliver-task'
                    && intent.taskId
                    ? { taskId: intent.taskId }
                    : {}),
                account: scope.account,
            }

            if (request.kind === 'approval-cancel')
                return await this.approvals.cancel(target, request.approvalId)

            return request.kind === 'approval-open'
                ? await this.approvals.open(
                    target,
                    {
                        approvalId: request.approvalId,
                        kind: request.approvalKind,
                        preview: request.preview,
                    },
                )
                : await this.approvals.take(target, request.approvalId)
        }

        if (request.kind === 'mcp')
            return this.mcp ? await this.mcp.execute(
                binding,
                intent,
                identity,
                request.request,
                async (commandId, command) => {
                    const result = await this.peerCommand(
                        binding,
                        scope,
                        identity,
                        {
                            ...request,
                            kind: 'peer-command',
                            commandId,
                            command,
                        },
                    )

                    return 'status' in result ? result : {
                        status: 'rejected',
                        commandId,
                        error: {
                            ...result,
                            recoverable: true,
                        },
                    }
                },
            ) : unavailable()

        if (request.kind === 'renew')
            return await this.ledger.renew(
                scope,
                identity,
                request.nativeThreadId,
                request,
            )

        if (request.kind === 'native-agent-observations')
            return await this.ledger.observeNativeAgents(
                scope,
                {
                    ...identity,
                    taskId,
                },
                binding,
                request,
            )

        if (request.kind === 'text')
            return intent.kind === 'deliver-message' ? await this.ledger.appendNativeText(
                scope,
                {
                    ...identity,
                    taskId,
                },
                request,
            ) : unavailable()

        if (request.kind === 'finish')
            return await this.ledger.finish(
                scope,
                {
                    ...identity,
                    taskId,
                },
                request.outcome,
                request.assistantText,
                request.providerQuota,
            )

        if (request.kind === 'peer-command')
            return await this.peerCommand(
                binding,
                scope,
                identity,
                request,
            )

        if (intent.kind !== 'deliver-task')
            return unavailable()

        return await this.service.sessions.command(
            {
                protocolVersion: 1,
                workspaceId: binding.workspaceId,
                conversationAssetId: binding.conversationAssetId,
                commandId: request.commandId,
                sessionGeneration: binding.sessionGeneration,
                command: {
                    kind: 'complete',
                    taskId,
                    attemptId,
                    ownershipEpoch: request.ownershipEpoch,
                    summary: request.summary,
                },
            },
            {
                kind: 'participant',
                participantId: binding.participantId,
                ownerId,
                userId: scope.userId,
            },
        )
    }

    private async peerCommand(
        binding: ExecutionBinding,
        scope: ConversationExecutionScope,
        identity: ConversationAttemptIdentity,
        request: Extract<ConversationParticipantExecutionRequest, { kind: 'peer-command' }>,
        nativeQuestion = false,
    ) {
        let command: ConversationSessionCommandRequest

        try {
            command = this.protocol.parse(
                'session',
                {
                    protocolVersion: 1,
                    workspaceId: binding.workspaceId,
                    conversationAssetId: binding.conversationAssetId,
                    commandId: request.commandId,
                    sessionGeneration: binding.sessionGeneration,
                    command: request.command,
                },
            )
        } catch {
            return unavailable()
        }

        if (
            !peerKinds.has(command.command.kind)
            || (command.command.kind === 'peer-message' && Boolean(command.command.nativeQuestion) !== nativeQuestion)
        )
            return unavailable()

        return await this.service.sessions.command(
            command,
            {
                kind: 'participant',
                participantId: binding.participantId,
                ownerId: identity.ownerId,
                userId: scope.userId,
            },
            identity,
        )
    }

    private async content(
        pk: string,
        intent: ConversationStoredSessionIntent,
        binding: ExecutionBinding,
    ): Promise<ConversationParticipantDeliveryContent | undefined> {
        switch (intent.kind) {
            case 'deliver-message': {
                const turn = await this.repository.read<ConversationTurn>(pk, `TURN#${intent.turnId}`)

                if (
                    !turn
                    || turn.recipientParticipantId !== intent.participantId
                    || turn.userId !== intent.actorUserId
                    || turn.clientMessageId !== intent.commandId
                )
                    return undefined

                const { references } = turn

                if (references.length) {
                    try {
                        const access = await this.ports.authorize(
                            binding.workspaceId,
                            turn.userId,
                            false,
                        )

                        if (
                            access.organizationId !== binding.organizationId
                            || access.workspaceId !== binding.workspaceId
                            || access.userId !== turn.userId
                        )
                            return undefined

                        const current = await Promise.all(
                            references.map(
                                source => this.authorizeSource(
                                    this.repository,
                                    pk,
                                    turn.turnId,
                                    source,
                                    access,
                                ),
                            ),
                        )

                        if (current.some(
                            (source, index) => source.revision !== references[index].revision || source.blobHash !== references[index].blobHash,
                        ))
                            return undefined
                    } catch {
                        return undefined
                    }
                }

                return {
                    kind: intent.kind,
                    instruction: conversationResumeInstruction(
                        `turn ${turn.turnId}`,
                        intent,
                        conversationMessageText(turn.fragment),
                    ),
                    ...(turn.canvasId
                        || turn.documentId
                        ? { artifactTargets: conversationArtifactTargets(turn) }
                        : {}),
                    references: references.map(
                        (
                            {
                                assetId,
                                role,
                                revision,
                            },
                            index,
                        ) => ({
                            referenceId: index + 1,
                            assetId,
                            role,
                            revision,
                        }),
                    ),
                }
            }
            case 'deliver-task': {
                if (!intent.taskId)
                    return undefined

                const task = await this.repository.read<ConversationTask>(
                    pk,
                    conversationSessionKeys.task(intent.taskId),
                )

                if (
                    !task
                    || task.assigneeParticipantId !== intent.participantId
                )
                    return undefined

                const lineage = await new ConversationNativeWorkerFundingLineage(this.repository).delegatedSource(pk, task.taskId)
                const sourceConversationAssetId = lineage?.privateParent?.conversationAssetId ?? binding.conversationAssetId
                const turn = task.sourceTurnId ? await this.repository.read<ConversationTurn>(
                    conversationPartition(binding.organizationId, sourceConversationAssetId),
                    `TURN#${task.sourceTurnId}`,
                ) : undefined
                const source = turn?.userId === intent.actorUserId ? turn : undefined

                return {
                    kind: intent.kind,
                    instruction: conversationTaskInstruction(task, intent),
                    ...(source?.canvasId
                        || source?.documentId
                        ? { artifactTargets: conversationArtifactTargets(source) }
                        : {}),
                }
            }
            case 'steer': {
                if (intent.sessionCommandSeq === undefined)
                    return undefined

                const command = await this.repository.read<ConversationSessionCommandRecord>(
                    pk,
                    conversationSessionKeys.command(intent.sessionCommandSeq),
                )

                return command?.command.kind === 'steer'
                    && command.command.participantId === intent.participantId
                    ? {
                        kind: intent.kind,
                        instruction: command.command.instruction,
                    }
                    : undefined
            }
            case 'interrupt':
                return {
                    kind: intent.kind,
                    ...(intent.correction ? { correction: true as const } : {}),
                }
            case 'notify-delegator': {
                if (
                    !intent.attemptId
                    || !intent.taskId
                )
                    return undefined

                const row = intent.reportSeq === undefined
                    ? undefined
                    : await this.repository.read<ConversationTaskReport & {
                        pk?: string
                        sk?: string
                    }>(
                        pk,
                        conversationSessionKeys.report(intent.reportSeq),
                    )

                return {
                    kind: intent.kind,
                    taskId: intent.taskId,
                    attemptId: intent.attemptId,
                    ...(row?.delegatorParticipantId === intent.participantId && row.taskId === intent.taskId && row.attemptId === intent.attemptId && { reportSeq: row.reportSeq }),
                }
            }
            default:
                return undefined
        }
    }
}
