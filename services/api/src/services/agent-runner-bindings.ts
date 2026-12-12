import { createHash } from 'node:crypto'
import {
    isAgentFileGrantSelectionList,
    isCustomerRunnerBillingAttribution,
    type AgentFileGrantSelection,
    type AccountWorkContext,
    type AgentRunnerBillingAttribution,
    type ConversationParticipant,
    type ConversationParticipantHarness,
    type ConversationParticipantBinding,
    type ConversationSessionResourceClaim,
    type ConversationSessionStatus,
    type ConversationParticipantBindingScope,
} from '@lixpi/constants'
import {
    type AgentRunnerEnrollment,
} from '@lixpi/nats-subject-registry/agent-runner-enrollment'
import {
    conversationPartition,
    conversationSessionKeys,
    conversationSessionState,
    isConversationGenerationOpen,
    isConversationParticipantTreeOpen,
    type ConversationMeta,
    type ConversationRepository,
} from '../llm/agent/conversation-repository.ts'
import { allowsLocalClaudeRunner } from './agent-runner-directory.ts'
import { getAgentRunnerClaudeProfileScope } from './account-orchestration-options.ts'
import {
    RunnerAccountIdentity,
    type VerifiedRunnerAccount,
} from './runner-account-identity.ts'
import {
    type TransactOperation,
} from '@lixpi/dynamodb-service'

export type BoundRunnerParticipant = ConversationParticipantBinding & {
    customerId: string
    userId: string
    account?: AccountWorkContext
    claudeProfileScope?: string
    codexProfileScope?: string
    billing?: AgentRunnerBillingAttribution
    modelId?: string
    reasoningEffort?: string
    harness?: ConversationParticipantHarness
    customProtocolVersion?: 1
    nativeResumeHandle?: string
    nativeRestartEpoch?: number
    supportedOperations: string[]
    modelClass?: string
    profileId: string
    leaseExpiresAt: number
    fileGrants?: AgentFileGrantSelection[]
}

export const runnerSignInAllows = (
    binding: {
        claudeProfileScope?: string
        codexProfileScope?: string
        userId?: string
    },
    userId: string,
    account?: VerifiedRunnerAccount,
): boolean => {
    const {
        claudeProfileScope,
        codexProfileScope,
    } = binding

    if (
        !claudeProfileScope
        && !codexProfileScope
    )
        return true

    const identity = RunnerAccountIdentity.current(userId)
        ?? (process.env.ACCOUNT_ADMISSION_ENABLED === 'true' ? account : undefined)

    if (
        !process.env.STAGE
        || process.env.ENVIRONMENT !== 'local'
        || identity?.subject !== userId
        || binding.userId !== userId
    )
        return false

    const expected = getAgentRunnerClaudeProfileScope(process.env.STAGE, identity.identityKey)

    return (!claudeProfileScope || claudeProfileScope === expected)
        && (!codexProfileScope || codexProfileScope === expected)
}

export const runnerBindingAdmissionFence = (
    repository: ConversationRepository,
    pk: string,
    binding: BoundRunnerParticipant,
    now: number,
): TransactOperation => {
    const names: Record<string, string> = { '#expires': 'leaseExpiresAt' }
    const values: Record<string, unknown> = { ':now': now }
    const conditions = ['#expires > :now']
    const evidence = [
        'instanceId', 'runnerId', 'profileId', 'userId', 'customerId', 'harness', 'modelId', 'reasoningEffort', 'modelClass', 'fileGrants',
        'supportedOperations', 'claudeProfileScope', 'codexProfileScope', 'billing', 'customProtocolVersion', 'nativeDelegation',
    ] as const

    for (const key of evidence) {
        names[`#${key}`] = key

        if (binding[key] === undefined)
            conditions.push(`attribute_not_exists(#${key})`)
        else {
            values[`:${key}`] = binding[key]
            conditions.push(`#${key} = :${key}`)
        }
    }

    return {
        type: 'check',
        tableName: repository.tableName,
        key: {
            pk,
            sk: `PARTICIPANT_BINDING#${binding.sessionGeneration}#${binding.participantId}`,
        },
        conditionExpression: conditions.join(' AND '),
        expressionAttributeNames: names,
        expressionAttributeValues: values,
    }
}

type LaunchGrantEvidence = ConversationParticipantBindingScope & Pick<BoundRunnerParticipant, 'customerId' | 'profileId' | 'runnerId' | 'userId' | 'fileGrants'> & {
    launchRequestId: string
}

export const agentRunnerLaunchKey = (scope: ConversationParticipantBindingScope): string =>
    `RUNNER_LAUNCH#${scope.sessionGeneration}#${scope.participantId}`

export const agentRunnerInstanceId = (
    customerId: string,
    launchRequestId: string,
): string =>
    `sbx-${createHash('sha256').update(
        JSON.stringify([customerId, launchRequestId]),
    ).digest('hex').slice(0, 32)}`

const bindingKey = (scope: ConversationParticipantBindingScope) => `PARTICIPANT_BINDING#${scope.sessionGeneration}#${scope.participantId}`

const matchesScope = (
    binding: BoundRunnerParticipant,
    meta: ConversationMeta,
    generation: number,
): boolean =>
    binding.organizationId === meta.organizationId
        && binding.workspaceId === meta.workspaceId
        && binding.conversationAssetId === meta.conversationAssetId
        && binding.sessionGeneration === generation
        && typeof binding.runnerId === 'string'
        && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(binding.runnerId)
        && typeof binding.participantId === 'string'
        && /^[A-Za-z0-9_-]{1,128}$/u.test(binding.participantId)

export const readBoundGrants = async (
    repository: ConversationRepository,
    pk: string,
    binding: BoundRunnerParticipant,
    meta: ConversationMeta,
): Promise<AgentFileGrantSelection[]> => {
    if (binding.fileGrants !== undefined)
        return isAgentFileGrantSelectionList(binding.fileGrants) ? binding.fileGrants : []

    // Before grants were copied onto a binding, the verified launch used this
    // immutable ticket. Its complete identity must still match the binding.
    const ticket = await repository.read<LaunchGrantEvidence>(
        pk,
        agentRunnerLaunchKey(binding),
    )

    if (
        !ticket
        || ticket.organizationId !== meta.organizationId
        || ticket.workspaceId !== meta.workspaceId
        || ticket.conversationAssetId !== meta.conversationAssetId
        || ticket.sessionGeneration !== binding.sessionGeneration
        || ticket.participantId !== binding.participantId
        || ticket.runnerId !== binding.runnerId
        || ticket.customerId !== binding.customerId
        || ticket.profileId !== binding.profileId
        || ticket.userId !== binding.userId
        || typeof ticket.launchRequestId !== 'string'
        || agentRunnerInstanceId(ticket.customerId, ticket.launchRequestId) !== binding.instanceId
        || !isAgentFileGrantSelectionList(ticket.fileGrants)
    )
        return []

    return ticket.fileGrants
}

const PROJECTED_RESOURCE_CLAIMS = 50
const BINDINGS_PER_READ = 50
const MAX_BINDINGS_INSPECTED = 250

export const readConversationResourceClaims = async (
    repository: ConversationRepository,
    meta: ConversationMeta,
    now: number,
): Promise<Pick<ConversationSessionStatus, 'resourceClaims' | 'hasMoreResourceClaims'>> => {
    const pk = conversationPartition(meta.organizationId, meta.conversationAssetId)
    const { sessionGeneration } = conversationSessionState(meta)
    const claims: ConversationSessionResourceClaim[] = []
    let cursor: string | undefined
    let inspected = 0

    do {
        const page = await repository.query<BoundRunnerParticipant>(
            pk,
            `PARTICIPANT_BINDING#${sessionGeneration}#`,
            {
                after: cursor,
                limit: BINDINGS_PER_READ,
            },
        )
        const rows = await Promise.all(
            page.items.map(async binding => {
                if (!matchesScope(
                    binding,
                    meta,
                    sessionGeneration,
                ))
                    return []

                const grants = await readBoundGrants(
                    repository,
                    pk,
                    binding,
                    meta,
                )

                if (!grants.length)
                    return []

                const participant = await repository.read<ConversationParticipant>(
                    pk,
                    conversationSessionKeys.participant(binding.participantId),
                )
                const state: ConversationSessionResourceClaim['state'] = meta.sessionClosedAt !== undefined
                    || participant?.state === 'terminating'
                    ? 'releasing'
                    : participant?.sessionGeneration === sessionGeneration
                        && participant.state === 'available'
                        && binding.leaseExpiresAt > now
                        ? 'held'
                        : 'outcome-unknown'

                return grants.map(
                    ({
                        resourceId,
                        revision,
                        access,
                    }): ConversationSessionResourceClaim => ({
                        kind: 'host-file',
                        runnerId: binding.runnerId,
                        participantId: binding.participantId,
                        resourceId,
                        revision,
                        access,
                        state,
                    }),
                )
            }),
        )
        claims.push(...rows.flat())
        cursor = page.cursor
        inspected += page.items.length
    } while (
        cursor
        && claims.length <= PROJECTED_RESOURCE_CLAIMS
        && inspected < MAX_BINDINGS_INSPECTED
    )

    if (
        !claims.length
        && !cursor
    )
        return {}

    const latest = await repository.read<ConversationMeta>(pk, 'META')

    if (
        !latest
        || latest.sessionClearRequestedAt !== undefined
        || conversationSessionState(latest).sessionGeneration !== sessionGeneration
    )
        return {}

    return {
        resourceClaims: claims.slice(0, PROJECTED_RESOURCE_CLAIMS),
        hasMoreResourceClaims: claims.length > PROJECTED_RESOURCE_CLAIMS || cursor !== undefined,
    }
}

export class AgentRunnerBindings {
    constructor(
        private readonly repository: ConversationRepository,
        private readonly enrollment: (id: string) => AgentRunnerEnrollment | undefined,
    ) {}

    readonly resolve = async (scope: ConversationParticipantBindingScope): Promise<BoundRunnerParticipant | undefined> => {
        const partition = conversationPartition(scope.organizationId, scope.conversationAssetId)
        const [binding, meta] = await Promise.all([
            this.repository.read<BoundRunnerParticipant>(
                partition,
                bindingKey(scope),
            ),
            this.repository.read<ConversationMeta>(partition, 'META'),
        ])

        if (
            !binding
            || !meta
            || !this.admitted(binding)
            || binding.leaseExpiresAt <= Date.now()
            || meta.organizationId !== scope.organizationId
            || meta.workspaceId !== scope.workspaceId
            || !isConversationGenerationOpen(meta, scope.sessionGeneration)
            || binding.organizationId !== scope.organizationId
            || binding.workspaceId !== scope.workspaceId
            || binding.conversationAssetId !== scope.conversationAssetId
            || binding.participantId !== scope.participantId
            || binding.sessionGeneration !== scope.sessionGeneration
        )
            return undefined

        return (await isConversationParticipantTreeOpen(
            this.repository,
            partition,
            meta,
            scope.participantId,
        )) ? binding : undefined
    }

    async byInstance(
        runnerId: string,
        instanceId: string,
    ): Promise<BoundRunnerParticipant | undefined> {
        const binding = await this.repository.read<BoundRunnerParticipant>(`RUNNER_INSTANCES#${runnerId}`, `INSTANCE#${instanceId}`)

        if (
            !binding
            || binding.runnerId !== runnerId
            || binding.instanceId !== instanceId
        )
            return undefined

        const current = await this.resolve(binding)

        return current?.runnerId === runnerId
            && current.instanceId === instanceId
            ? current
            : undefined
    }

    private admitted(binding: BoundRunnerParticipant): boolean {
        const enrolled = this.enrollment(binding.runnerId)

        return Boolean(
            enrolled && enrolled.profileIds.includes(binding.profileId)
                && isCustomerRunnerBillingAttribution(binding.billing)
                && (!binding.codexProfileScope || (binding.billing.authMode === 'customer-sign-in' && enrolled.customerId === binding.customerId && allowsLocalClaudeRunner(
                    enrolled,
                    'codex-customer-sign-in',
                )))
                && (!binding.claudeProfileScope || (binding.billing.authMode === 'customer-sign-in'
                    && enrolled.customerId === binding.customerId
                    && allowsLocalClaudeRunner(enrolled, 'claude-customer-sign-in')))
                && (enrolled.location === 'lixpi-hosted' || enrolled.customerId === binding.customerId),
        )
    }
}
