import {
    type ConversationNativeAgentSummary,
    type ConversationNativeDelegation,
    type ConversationParticipant,
    type ConversationParticipantExecution,
    type ConversationTask,
    type WorkspaceAgentConfigurationObstacle,
    type WorkspaceAgentConfigurationState,
} from '@lixpi/constants'
import {
    type BoundRunnerParticipant,
} from '../../services/agent-runner-bindings.ts'
import { nativeAgentSummaryPrefix } from './conversation-native-agent-observations.ts'
import {
    conversationPartition,
    conversationSessionKeys,
    conversationSessionLifecycle,
    conversationSessionState,
    conversationWorkspacePartition,
    type ConversationMeta,
    type ConversationRepository,
    type ConversationStoredSessionIntent,
} from './conversation-repository.ts'
import {
    workspaceNativeRestartKey,
    type WorkspaceNativeRestartEvidence,
    type WorkspaceAgentConfigurationAccess,
} from './workspace-agent-configuration.ts'

const activeRuns = new Set([
    'queued',
    'running',
    'waiting-tools',
    'waiting-input',
    'stopping',
    'needs-reauthentication',
])
const activeTasks = new Set([
    'accepted',
    'awaiting-review',
    'running',
    'outcome-unknown',
])
const activeIntents = new Set([
    'pending',
    'offered',
    'waiting',
])
const activeNativeChildren = new Set([
    'running',
    'waiting',
    'unknown',
])
const maxRows = 1_000

type Row = { sk: string }
type Scope = Pick<WorkspaceAgentConfigurationAccess, 'organizationId' | 'workspaceId'>

const labels: Record<string, string> = {
    run: 'Conversation run',
    graph: 'Graph invocation',
    queue: 'Queued turn',
    task: 'Agent task',
    execution: 'Participant execution',
    intent: 'Participant delivery',
    child: 'Native subagent',
    approval: 'Pending approval',
    lead: 'Lead setup',
    unknown: 'Unverified workspace activity',
}

export class WorkspaceAgentConfigurationActivity {
    constructor(private readonly repository: ConversationRepository) {}

    async *conversations(scope: Scope): AsyncGenerator<ConversationMeta> {
        const workspace = conversationWorkspacePartition(scope.organizationId, scope.workspaceId)

        for await (const entry of this.rows<Row & { conversationAssetId: string }>(workspace, 'CONVERSATION#')) {
            const meta = await this.repository.read<ConversationMeta>(
                conversationPartition(scope.organizationId, entry.conversationAssetId),
                'META',
            )

            if (
                meta?.workspaceId === scope.workspaceId
                && (meta.expiresAt === undefined || meta.expiresAt * 1000 > Date.now())
                && !['closed', 'cleared'].includes(
                    conversationSessionLifecycle(meta),
                )
            )
                yield meta
        }
    }

    async scan(access: WorkspaceAgentConfigurationAccess): Promise<WorkspaceAgentConfigurationObstacle[]> {
        const obstacles: WorkspaceAgentConfigurationObstacle[] = []

        try {
            for await (const meta of this.conversations(access)) {
                const pk = conversationPartition(meta.organizationId, meta.conversationAssetId)
                const generation = conversationSessionState(meta).sessionGeneration
                const own = meta.ownerUserId === access.userId
                const add = (
                    kind: string,
                    reference: string,
                    canInterrupt = false,
                ) => {
                    if (obstacles.length >= maxRows)
                        throw new Error('WORKSPACE_AGENT_ACTIVITY_SCAN_LIMIT')

                    obstacles.push({
                        id: [meta.conversationAssetId, kind, reference].join('/'),
                        conversationId: meta.conversationAssetId,
                        kind,
                        label: labels[kind]!,
                        canInterrupt,
                    })
                }

                if (
                    meta.run
                    && activeRuns.has(meta.run.state)
                )
                    add(
                        'run',
                        meta.run.runId,
                        own && meta.run.state !== 'stopping',
                    )

                if (meta.graphInvocation)
                    add('graph', meta.graphInvocation.nonce)

                if (conversationSessionLifecycle(meta) !== 'active')
                    add('unknown', 'session-shutdown')

                const lead = meta.pendingLeadChange ?? meta.inheritedLead

                if (
                    lead
                    && !lead.failedReason
                )
                    add('lead', lead.commandId)

                for await (const queued of this.rows<Row & {
                    turnId: string
                    workspaceAdmissionHold?: string
                }>(pk, 'QUEUED#'))
                    if (!queued.workspaceAdmissionHold)
                        add(
                            'queue',
                            queued.turnId,
                            own,
                        )

                for await (const task of this.rows<ConversationTask>(pk, 'TASK#'))
                    if (
                        task.sessionGeneration === generation
                        && activeTasks.has(task.state)
                    )
                        add(
                            'task',
                            task.taskId,
                            own && (['accepted', 'awaiting-review'].includes(task.state)
                        || (task.state === 'running' && !!task.currentAttemptId)),
                        )

                for await (const execution of this.rows<ConversationParticipantExecution>(pk, 'EXECUTION#'))
                    if (
                        execution.sessionGeneration === generation
                        && execution.activeAttemptId
                    )
                        add(
                            'execution',
                            execution.activeAttemptId,
                            own
                                && !!await this.ownedNativeBinding(
                                    pk,
                                    generation,
                                    execution.participantId,
                                    access.userId,
                                ),
                        )

                for await (const intent of this.rows<ConversationStoredSessionIntent>(pk, 'SESSION_INTENT#'))
                    if (
                        intent.sessionGeneration === generation
                        && activeIntents.has(intent.state)
                        && intent.kind !== 'interrupt'
                    )
                        add(
                            'intent',
                            String(intent.intentSeq),
                            own && ['deliver-message', 'deliver-task'].includes(intent.kind),
                        )

                const children = nativeAgentSummaryPrefix(generation)

                for await (const row of this.rows<Row & { summary: ConversationNativeAgentSummary }>(pk, children)) {
                    const child = row.summary

                    if (
                        !child
                        || child.sessionGeneration !== generation
                        || row.sk !== children + child.observationId
                        || !child.parentParticipantId
                        || !child.parentAttemptId
                    ) {
                        add('unknown', row.sk)

                        continue
                    }

                    if (activeNativeChildren.has(child.state)) {
                        const stopped = await this.repository.read<WorkspaceNativeRestartEvidence>(
                            pk,
                            workspaceNativeRestartKey(
                                generation,
                                child.parentParticipantId,
                                child.parentAttemptId,
                            ),
                        )

                        if (stopped)
                            continue

                        const parent = await this.repository.read<ConversationParticipant>(
                            pk,
                            conversationSessionKeys.participant(child.parentParticipantId),
                        )
                        const verifiedParent = parent?.sessionGeneration === generation && parent.harness === child.harness

                        add(
                            verifiedParent ? 'child' : 'unknown',
                            child.observationId,
                            own && verifiedParent && !!await this.ownedNativeBinding(
                                pk,
                                generation,
                                child.parentParticipantId,
                                access.userId,
                            ),
                        )
                    }
                }

                for await (const approval of this.rows<Row & {
                    expiresAt: number
                    answer?: object
                    consumed?: boolean
                    participantId?: string
                    attemptId?: string
                }>(pk, `CONVERSATION_APPROVAL#${generation}#`))
                    if (
                        !approval.answer
                        && !approval.consumed
                        && approval.expiresAt > Date.now()
                        && !(approval.participantId && approval.attemptId && (await this.repository.read(
                            pk,
                            workspaceNativeRestartKey(
                                generation,
                                approval.participantId,
                                approval.attemptId,
                            ),
                        )))
                    )
                        add('approval', approval.sk)

                const latest = await this.repository.read<ConversationMeta>(pk, 'META')

                if (latest?.revision !== meta.revision)
                    add('unknown', 'revision')
            }
        } catch {
            obstacles.push({
                id: 'unknown',
                kind: 'unknown',
                label: labels.unknown!,
                canInterrupt: false,
            })
        }

        return obstacles
    }

    async *interruptTargets(
        meta: ConversationMeta,
        userId: string,
        obstacles: WorkspaceAgentConfigurationObstacle[],
    ): AsyncGenerator<{
        binding: BoundRunnerParticipant
        attemptIds: string[]
    }> {
        const pk = conversationPartition(meta.organizationId, meta.conversationAssetId)
        const generation = conversationSessionState(meta).sessionGeneration
        const relevant = obstacles.filter(obstacle => obstacle.conversationId === meta.conversationAssetId)
        const childIds = new Set(
            relevant.filter(obstacle => obstacle.kind === 'child').map(obstacle => obstacle.id.split('/').at(-1)),
        )
        const executionIds = new Set(
            relevant.filter(obstacle => obstacle.kind === 'execution').map(obstacle => obstacle.id.split('/').at(-1)),
        )
        const selected = new Map<string, Set<string>>()

        const add = (
            participantId: string,
            attemptId: string,
        ) => {
            const attempts = selected.get(participantId) ?? new Set<string>()

            attempts.add(attemptId)
            selected.set(participantId, attempts)
        }

        for (const childId of childIds) {
            const row = await this.repository.read<{ summary: ConversationNativeAgentSummary }>(pk, nativeAgentSummaryPrefix(generation) + childId)
            const child = row?.summary

            if (
                child?.sessionGeneration === generation
                && activeNativeChildren.has(child.state)
            )
                add(child.parentParticipantId, child.parentAttemptId)
        }

        for await (const execution of this.rows<ConversationParticipantExecution>(pk, 'EXECUTION#'))
            if (
                execution.sessionGeneration === generation
                && execution.activeAttemptId
                && executionIds.has(execution.activeAttemptId)
            )
                add(execution.participantId, execution.activeAttemptId)

        for (const [participantId, attempts] of selected) {
            const binding = await this.ownedNativeBinding(
                pk,
                generation,
                participantId,
                userId,
            )

            if (
                binding
                && attempts.size <= 40
            )
                yield {
                    binding,
                    attemptIds: [...attempts],
                }
        }
    }

    private async ownedNativeBinding(
        pk: string,
        generation: number,
        participantId: string,
        userId: string,
    ): Promise<BoundRunnerParticipant | undefined> {
        const binding = await this.repository.read<BoundRunnerParticipant>(pk, `PARTICIPANT_BINDING#${generation}#${participantId}`)

        return binding?.userId === userId
            && (binding.harness === 'codex' || binding.harness === 'claude-code')
            && !!binding.nativeResumeHandle
            ? binding
            : undefined
    }

    async *bindings(meta: ConversationMeta): AsyncGenerator<BoundRunnerParticipant> {
        const pk = conversationPartition(meta.organizationId, meta.conversationAssetId)
        const generation = conversationSessionState(meta).sessionGeneration

        for await (const binding of this.rows<BoundRunnerParticipant>(pk, `PARTICIPANT_BINDING#${generation}#`))
            if (
                binding.harness === 'codex'
                || binding.harness === 'claude-code'
            )
                yield binding
    }

    async nativeStatus(scope: Scope): Promise<WorkspaceAgentConfigurationState['nativeSubagentStatus']> {
        const unknown: ConversationNativeDelegation = {
            control: 'unknown',
            observation: 'unknown',
        }
        const observed = {
            codex: [] as ConversationNativeDelegation[],
            'claude-code': [] as ConversationNativeDelegation[],
        }

        try {
            for await (const conversation of this.conversations(scope))
                for await (const binding of this.bindings(conversation))
                    if (
                        binding.leaseExpiresAt > Date.now()
                        && (binding.harness === 'codex' || binding.harness === 'claude-code')
                    )
                        observed[binding.harness].push(binding.nativeDelegation ?? unknown)
        } catch {
            return {
                codex: unknown,
                'claude-code': unknown,
            }
        }

        const agreed = (entries: ConversationNativeDelegation[]): ConversationNativeDelegation => {
            const first = entries[0]

            return first
                && entries.every(
                    entry => entry.control === first.control
                    && entry.observation === first.observation
                    && entry.effectiveMode === first.effectiveMode,
                )
                ? first
                : unknown
        }

        return {
            codex: agreed(observed.codex),
            'claude-code': agreed(observed['claude-code']),
        }
    }

    private async *rows<T>(
        pk: string,
        prefix: string,
    ): AsyncGenerator<T> {
        let after: string | undefined
        let count = 0

        do {
            const page = await this.repository.query<T>(
                pk,
                prefix,
                { after },
            )

            for (const row of page.items) {
                if (++count > maxRows)
                    throw new Error('WORKSPACE_AGENT_ACTIVITY_SCAN_LIMIT')

                yield row
            }

            after = page.cursor
        } while (after)
    }
}
