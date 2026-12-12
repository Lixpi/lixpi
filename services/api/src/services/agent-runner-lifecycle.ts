import { createHash } from 'node:crypto'
import {
    AGENT_OWNER_LEASE_MS,
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    allowsAgentFileGrant,
    exceedsAgentHelperDepth,
    exhaustsAgentHelperLaunches,
    isAgentFileGrantSelectionList,
    getDynamoDbTableStageName,
    resolveAccountAgentOrchestration,
    sameAgentOrchestrationSession,
    supportsAgentRunnerAuthMode,
    type AgentFileGrantSelection,
    type AccountAgentOrchestration,
    type AgentHelperLaunchGrant,
    type AgentHelperLaunchPolicy,
    type AgentHelperLaunchProfile,
    type AgentOrchestrationAuthMode,
    type ConversationParticipant,
    type ConversationNativeDelegation,
    type WorkspaceNativeHarness,
    type ConversationParticipantHarness,
    type ConversationParticipantBindingScope,
    type ConversationSessionCommand,
    type ConversationSessionCommandRecord,
    type ConversationSessionIntent,
} from '@lixpi/constants'
import {
    isTransactionConditionalCheckFailure,
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
    type default as NatsService,
} from '@lixpi/nats-service'
import { ConversationModelRouting } from '../llm/agent/conversation-model-routing.ts'
import {
    type ConversationAdapters,
} from '../llm/agent/conversation-adapters.ts'
import {
    type ConversationParticipantLifecyclePort,
} from '../llm/agent/conversation-participant-router.ts'
import {
    conversationPartition,
    conversationSessionKeys,
    conversationSessionState,
    isConversationGenerationOpen,
    isConversationParticipantTreeOpen,
    type ConversationMeta,
    type ConversationRepository,
} from '../llm/agent/conversation-repository.ts'
import {
    defaultWorkspaceAgentSettings,
    readWorkspaceAgentConfiguration,
} from '../llm/agent/workspace-agent-configuration.ts'
import User from '../models/user.ts'
import {
    getAgentRunnerClaudeProfileScope,
    getAgentRunnerCustomerId,
} from './account-orchestration-options.ts'
import {
    agentRunnerInstanceId,
    agentRunnerLaunchKey,
    type BoundRunnerParticipant,
} from './agent-runner-bindings.ts'
import {
    allowsLocalClaudeRunner,
    type AgentRunnerDirectory,
} from './agent-runner-directory.ts'

type ChildCommand = Extract<ConversationSessionCommand, { kind: 'request-child' }>
type Ticket = ConversationParticipantBindingScope & {
    userId: string
    customerId: string
    runnerId: string
    profileId: string
    launchRequestId: string
    launchExpiresAt: number
    authMode: AgentOrchestrationAuthMode
    billingPrincipalId: string
    profileScope?: string
    parentInstanceId?: string
    fileGrants?: AgentFileGrantSelection[]
    grantId?: string
    // Set when the account's helper launch policy, not a session-scoped
    // grant, authorized this agent-initiated launch.
    teamLaunch?: true
}
// A launch names at most one authority. A session-scoped grant keeps its own
// counted allowance; the account policy authorizes a profile for every agent
// in the person's sessions.
type LaunchAuthority = {
    grant?: AgentHelperLaunchGrant
    team?: true
}
type ProfileTarget = Pick<Ticket, 'runnerId' | 'profileId'> & LaunchAuthority
type ProfileChoice = ProfileTarget & Pick<Ticket, 'authMode'> & { codexSettingsSignIn?: true }
type ProfileOption = ProfileChoice & { freeSlots: number }
type TeamAllowance = {
    ownerId: string
    ownerRevision?: number
    policy?: AgentHelperLaunchPolicy
}
type Instance = RunnerTarget & {
    profileId: string
    authMode: AgentOrchestrationAuthMode
    billingPrincipalId: string
    profileScope?: string
    availability: string
    leaseExpiresAt: number
    harness?: ConversationParticipant['harness']
    restartEpoch?: number
    restartQuiesced?: boolean
    restartContainerId?: string
    restartResumeHandle?: string
    nativePreparationFailure?: 'claude-sign-in-required'
    nativeBinding?: {
        customProtocolVersion?: 1
        modelId?: string
        reasoningEffort?: string
        supportedOperations: string[]
        nativeResumeHandle?: string
        nativeDelegation?: ConversationNativeDelegation
    }
}
type ControlReply = {
    ok: boolean
    instance?: Instance
    cancellation?: {
        target: RunnerTarget
        launchRequestId: string
    }
    code?: string
    responseLost?: true
}
type Outcome = Awaited<ReturnType<ConversationParticipantLifecyclePort['apply']>>
// Runner enrollment permits a reply for ten seconds. Leave time for
// JetStream transport and broker scheduling within that window.
const controlTimeoutMs = 8_000
const CLAUDE_SIGN_IN_REQUIRED = 'CONVERSATION_CLAUDE_SIGN_IN_REQUIRED'
type Takeover = {
    grantId: string
    leadRevision: number
    eligibleTierIds?: string[]
}
type LaunchIntent = ConversationSessionIntent & { takeoverLaunch?: Takeover }

const waiting = (reason: string): Outcome => ({
    status: 'waiting',
    reason,
})
const unknown = (reason: string): Outcome => ({
    status: 'unknown',
    reason,
})
const closed = (): Outcome => waiting('CONVERSATION_LAUNCH_SCOPE_CLOSED')
const stoppedKey = (scope: ConversationParticipantBindingScope) => `RUNNER_STOP#${scope.sessionGeneration}#${scope.participantId}`
const bindingKey = (scope: ConversationParticipantBindingScope) => `PARTICIPANT_BINDING#${scope.sessionGeneration}#${scope.participantId}`
const fingerprint = (parts: unknown[]) => createHash('sha256').update(
    JSON.stringify(parts),
).digest('hex')
const instanceIdFor = (ticket: Ticket) => agentRunnerInstanceId(ticket.customerId, ticket.launchRequestId)

const target = (ticket: Ticket) => ({
    customerId: ticket.customerId,
    organizationId: ticket.organizationId,
    workspaceId: ticket.workspaceId,
    conversationId: ticket.conversationAssetId,
    sessionGeneration: ticket.sessionGeneration,
    participantId: ticket.participantId,
    instanceId: instanceIdFor(ticket),
})
type RunnerTarget = ReturnType<typeof target>

const belongs = (
    ticket: Ticket,
    instance: Instance,
): boolean => instance.profileId === ticket.profileId && sameTarget(
    target(ticket),
    instance,
)

const sameBilling = (
    ticket: Ticket,
    instance: Instance,
): boolean => instance.authMode === ticket.authMode && instance.billingPrincipalId === ticket.billingPrincipalId
    && instance.profileScope === ticket.profileScope

const isClaudeSubscription = (ticket: Ticket): boolean => ticket.authMode === 'customer-sign-in' && ticket.profileScope !== undefined

const needsClaudeSignIn = (
    ticket: Ticket,
    instance: Instance,
): boolean => isClaudeSubscription(ticket)
    && instance.harness === 'claude-code'
    && !instance.nativeBinding
    && instance.nativePreparationFailure === 'claude-sign-in-required'

const verifiedNativeDelegation = (
    value: ConversationNativeDelegation | undefined,
    requested: boolean,
): ConversationNativeDelegation | undefined => {
    const expected = requested ? 'native-allowed' : 'managed-only'

    if (
        !value
        || !['supported', 'unsupported', 'unknown'].includes(value.control)
        || !['supported', 'unsupported', 'unknown'].includes(value.observation)
        || (value.effectiveMode !== undefined && (value.control !== 'supported' || value.effectiveMode !== expected))
    )
        return undefined

    return {
        control: value.control,
        observation: value.observation,
        ...(value.effectiveMode && { effectiveMode: value.effectiveMode }),
    }
}

const sameTarget = (
    expected: RunnerTarget,
    observed: RunnerTarget,
): boolean => Object.entries(expected).every(([key, value]) => observed[key as keyof RunnerTarget] === value)

const profileKey = (profile: AgentHelperLaunchProfile): string => JSON.stringify([profile.runnerId, profile.profileId])

const helperLaunchesKey = (ticket: Ticket): string => `HELPER_LAUNCHES#${ticket.sessionGeneration}`

// Automatic selection prefers the runner with the most free capacity and
// breaks ties by profile so equal inventory always yields the same choice.
const compareOptions = (
    first: ProfileOption,
    second: ProfileOption,
): number => second.freeSlots - first.freeSlots || profileKey(first).localeCompare(
    profileKey(second),
)

const preferredOption = (options: ProfileOption[]): ProfileOption => options.toSorted(compareOptions)[0]!

export class AgentRunnerLifecycle implements ConversationParticipantLifecyclePort {
    constructor(
        private readonly repository: ConversationRepository,
        private readonly directory: AgentRunnerDirectory,
        private readonly transport: Pick<NatsService, 'request'>,
        private readonly adapters: ConversationAdapters,
    ) {}

    readonly apply = async (
        meta: ConversationMeta,
        intent: LaunchIntent,
    ): Promise<Outcome> => {
        if (
            !intent.participantId
            || !intent.actorUserId
            || !intent.sessionCommandSeq
        )
            return waiting('CONVERSATION_RUNNER_TARGET_UNAVAILABLE')

        const scope: ConversationParticipantBindingScope = {
            organizationId: meta.organizationId,
            workspaceId: meta.workspaceId,
            conversationAssetId: meta.conversationAssetId,
            sessionGeneration: intent.sessionGeneration,
            participantId: intent.participantId,
        }

        if (intent.kind === 'terminate')
            return this.stopInstance(scope, false)

        if (intent.kind !== 'launch-child')
            return waiting('CONVERSATION_RUNNER_CONTROL_UNAVAILABLE')

        const pk = conversationPartition(meta.organizationId, meta.conversationAssetId)
        const command = await this.repository.read<ConversationSessionCommandRecord>(
            pk,
            conversationSessionKeys.command(intent.sessionCommandSeq),
        )

        const selection = command?.command.kind === 'request-child'
            ? command.command
            : command?.command.kind === 'delegate'
                && command.command.independent
                && command.command.delegatorParticipantId === intent.parallelLaunch?.parentParticipantId
                ? intent.parallelLaunch
                : undefined

        if (
            !command
            || !selection
            || selection.childParticipantId !== scope.participantId
            || command.commandId !== intent.commandId
            || command.sessionGeneration !== scope.sessionGeneration
            || command.actor.userId !== intent.actorUserId
        )
            return waiting('CONVERSATION_LAUNCH_COMMAND_UNAVAILABLE')

        const fileGrants = selection.fileGrants ?? []

        if (
            !isAgentFileGrantSelectionList(fileGrants)
            || (fileGrants.length > 0 && (!selection.runnerId || !selection.profileId || intent.takeoverLaunch))
        )
            return waiting('CONVERSATION_FILE_GRANT_UNAVAILABLE')

        const saved = await this.repository.read<Ticket>(
            pk,
            agentRunnerLaunchKey(scope),
        )
        const eligible = await this.openMeta(
            pk,
            scope,
            selection.parentParticipantId,
            intent,
        )

        if (!eligible) {
            if (!saved)
                return closed()

            if (
                intent.takeoverLaunch
                && (await this.completedTakeover(
                    pk,
                    scope,
                    selection.parentParticipantId,
                    intent,
                    saved,
                ))
            )
                return { status: 'delivered' }

            return this.compensate(pk, saved)
        }

        const access = await this.adapters.authorize(
            scope.workspaceId,
            intent.actorUserId,
            true,
        )

        const identity = access.runnerIdentity ?? access.account

        if (
            identity?.subject !== intent.actorUserId
            || access.organizationId !== scope.organizationId
            || access.workspaceId !== scope.workspaceId
            || access.userId !== intent.actorUserId
        )
            return waiting('ACCOUNT_RUNNER_ENROLLMENT_UNAVAILABLE')

        const customerId = getAgentRunnerCustomerId(identity.identityKey)
        const launchRequestId = fingerprint([scope, intent.commandId])

        if (
            saved
            && (saved.customerId !== customerId || saved.userId !== intent.actorUserId || saved.launchRequestId !== launchRequestId)
        )
            return waiting('CONVERSATION_LAUNCH_PRINCIPAL_MISMATCH')

        if (saved?.authMode === 'lixpi-metered') {
            const result = await this.stopTicket(saved, false)

            return result.status === 'delivered' ? waiting('CONVERSATION_NATIVE_METERING_UNAVAILABLE') : result
        }

        const preferences = (await User.get(intent.actorUserId))?.preferences?.orchestration

        if (!preferences)
            return waiting('CONVERSATION_LAUNCH_PREFERENCES_REQUIRED')

        const delegated = command.actor.kind === 'participant' || Boolean(intent.recoveryLaunch || intent.parallelLaunch)
        // Agent-initiated helpers share the person's team limits. A takeover
        // replaces the lead under its own grant and does not count as a helper.
        const helperLaunch = delegated && !intent.takeoverLaunch
        const ownerPreferences = helperLaunch
            && meta.ownerUserId !== intent.actorUserId
            ? (await User.get(meta.ownerUserId))?.preferences?.orchestration
            : preferences
        const maxDepth = ownerPreferences?.helperLaunch?.maxDepth

        if (
            helperLaunch
            && !saved
            && maxDepth !== undefined
            && exceedsAgentHelperDepth(ownerPreferences?.helperLaunch, await this.spawnLevel(
                pk,
                scope.participantId,
                maxDepth + 1,
            ))
        )
            return waiting('CONVERSATION_HELPER_DEPTH_EXCEEDED')

        const choice = await this.selectProfile(
            meta,
            scope,
            selection,
            preferences,
            customerId,
            delegated,
            intent,
            saved,
        )

        if (typeof choice === 'string') {
            if (
                (choice === 'CONVERSATION_FILE_GRANT_UNAVAILABLE' || choice === 'CONVERSATION_AUTH_MODE_CHANGED' || (choice === 'CONVERSATION_AUTH_MODE_UNAVAILABLE' && saved?.profileScope !== undefined))
                && saved
            ) {
                const stopped = await this.stopTicket(saved, false)

                if (stopped.status !== 'delivered')
                    return stopped
            }

            return waiting(choice)
        }

        const profileScope = (selection.harness === 'claude-code' || choice.codexSettingsSignIn === true)
            && choice.authMode === 'customer-sign-in'
            ? getAgentRunnerClaudeProfileScope(process.env.STAGE!, identity.identityKey)
            : undefined

        if (
            saved
            && saved.profileScope !== profileScope
        )
            return this.stopBillingMismatch(saved)

        let ticket = saved

        if (!ticket) {
            const parent = await this.repository.read<BoundRunnerParticipant>(
                pk,
                bindingKey({
                    ...scope,
                    participantId: selection.parentParticipantId,
                }),
            )

            if (
                fileGrants.length
                && (command.actor.kind === 'participant' || selection.parentParticipantId !== CONVERSATION_DEFAULT_PARTICIPANT_ID)
                && (parent?.runnerId !== choice.runnerId ||
                    parent.customerId !== customerId ||
                    parent.organizationId !== scope.organizationId ||
                    parent.workspaceId !== scope.workspaceId ||
                    parent.conversationAssetId !== scope.conversationAssetId ||
                    parent.sessionGeneration !== scope.sessionGeneration ||
                    parent.participantId !== selection.parentParticipantId)
            )
                return waiting('CONVERSATION_FILE_GRANT_PARENT_REQUIRED')

            ticket = {
                ...scope,
                customerId,
                runnerId: choice.runnerId,
                profileId: choice.profileId,
                launchRequestId,
                launchExpiresAt: Date.now() + 5 * AGENT_OWNER_LEASE_MS,
                authMode: choice.authMode,
                userId: intent.actorUserId,
                billingPrincipalId: fingerprint([customerId, choice.authMode]),
                ...(profileScope && { profileScope }),
                ...(fileGrants.length && { fileGrants }),
                ...(choice.grant && { grantId: choice.grant.grantId }),
                ...(choice.team && { teamLaunch: true }),
                ...(!intent.takeoverLaunch && parent?.runnerId === choice.runnerId && { parentInstanceId: parent.instanceId }),
            }
            const reserved = await this.reserve(
                pk,
                eligible,
                ticket,
                preferences.revision,
                access.fences,
                choice.grant,
                helperLaunch ? {
                    policy: ownerPreferences?.helperLaunch,
                    ownerId: meta.ownerUserId,
                    ownerRevision: ownerPreferences?.revision,
                } : undefined,
            )

            if (reserved)
                return reserved
        }

        if (ticket.authMode === 'lixpi-metered')
            return waiting('CONVERSATION_NATIVE_METERING_UNAVAILABLE')

        if (!Number.isSafeInteger(ticket.launchExpiresAt))
            return waiting('CONVERSATION_LAUNCH_TICKET_EXPIRED')

        const current = () => this.openMeta(
            pk,
            scope,
            selection.parentParticipantId,
            intent,
        )

        if (!(await current()))
            return this.compensate(pk, ticket)

        const stopped = await this.repository.read<{ reason?: typeof CLAUDE_SIGN_IN_REQUIRED }>(
            pk,
            stoppedKey(ticket),
        )

        if (stopped)
            return waiting(stopped.reason ?? 'CONVERSATION_RUNNER_INSTANCE_STOPPED')

        const {
            instanceId: _instanceId,
            ...launchScope
        } = target(ticket)
        const leaseExpiresAt = () => Math.min(Date.now() + AGENT_OWNER_LEASE_MS, access.account?.tokenExpiresAt ?? Infinity)
        const expiresAt = leaseExpiresAt()

        if (expiresAt <= Date.now())
            return waiting('ACCOUNT_ADMISSION_DENIED')

        const nativeHarness = selection.harness === 'codex'
            || selection.harness === 'claude-code'
            ? selection.harness
            : undefined
        const workspace = nativeHarness ? await readWorkspaceAgentConfiguration(this.repository, ticket) : undefined
        const nativeSubagents = nativeHarness
            ? (workspace?.applied.settings ?? defaultWorkspaceAgentSettings).nativeSubagents[nativeHarness]
            : undefined
        const acknowledged = await this.control(
            ticket.runnerId,
            {
                kind: 'launch',
                request: {
                    ...launchScope,
                    launchRequestId,
                    profileId: ticket.profileId,
                    grants: ticket.fileGrants ?? [],
                    ...(nativeSubagents !== undefined && { nativeSubagents }),
                    authMode: ticket.authMode,
                    billingPrincipalId: ticket.billingPrincipalId,
                    ...(ticket.profileScope && { profileScope: ticket.profileScope }),
                    ...(ticket.parentInstanceId && { parentInstanceId: ticket.parentInstanceId }),
                },
                launchExpiresAt: ticket.launchExpiresAt,
                leaseExpiresAt: expiresAt,
            },
        )

        if (!(await current()))
            return this.compensate(pk, ticket)

        const inspect = async () =>
            await this.control(
                ticket.runnerId,
                {
                    kind: 'inspect',
                    target: target(ticket),
                },
            )
        const launched = acknowledged.responseLost ? await inspect() : acknowledged

        if (
            acknowledged.responseLost
            && !(await current())
        )
            return this.compensate(pk, ticket)

        if (
            !launched.ok
            || !launched.instance
            || !belongs(ticket, launched.instance)
        ) {
            if (acknowledged.responseLost)
                return unknown('CONVERSATION_LAUNCH_OUTCOME_UNKNOWN')

            if (
                launched.code === 'claude-sign-in-required'
                && isClaudeSubscription(ticket)
            )
                return this.stopForMissingClaudeSignIn(ticket)

            if (
                launched.code === 'codex-sign-in-required'
                && selection.harness === 'codex'
                && ticket.profileScope
            ) {
                const stopped = await this.stopTicket(
                    ticket,
                    false,
                    'CONVERSATION_CODEX_SIGN_IN_REQUIRED',
                )

                return stopped.status === 'delivered' ? waiting('CONVERSATION_CODEX_SIGN_IN_REQUIRED') : stopped
            }

            if (launched.code === 'capacity-exhausted')
                return waiting(
                    this.directory.enrollment(ticket.runnerId)?.location === 'lixpi-hosted'
                        ? 'CONVERSATION_HOSTED_RUNNER_CAPACITY_UNAVAILABLE'
                        : 'CONVERSATION_RUNNER_CAPACITY_UNAVAILABLE',
                )

            return launched.code === 'engine-failure'
                ? unknown('CONVERSATION_LAUNCH_OUTCOME_UNKNOWN')
                : waiting(launched.code ?? 'CONVERSATION_LAUNCH_UNCONFIRMED')
        }

        if (!sameBilling(ticket, launched.instance))
            return this.stopBillingMismatch(ticket)

        if (needsClaudeSignIn(ticket, launched.instance))
            return this.stopForMissingClaudeSignIn(ticket)

        if (launched.instance.availability === 'stopped')
            return waiting('CONVERSATION_RUNNER_INSTANCE_STOPPED')

        const inspected = acknowledged.responseLost ? launched : await inspect()

        if (!(await current()))
            return this.compensate(pk, ticket)

        if (
            !inspected.ok
            || !inspected.instance
            || !belongs(ticket, inspected.instance)
        )
            return unknown('CONVERSATION_NATIVE_BINDING_PENDING')

        const instance = inspected.instance

        if (!sameBilling(ticket, instance))
            return this.stopBillingMismatch(ticket)

        if (needsClaudeSignIn(ticket, instance))
            return this.stopForMissingClaudeSignIn(ticket)

        const binding = instance.nativeBinding
        const custom = selection.harness === 'custom'
        const validModelId = typeof binding?.modelId === 'string'
            && binding.modelId.trim().length > 0
            && Buffer.byteLength(binding.modelId) <= 256
        const reasoningEffort = binding?.reasoningEffort
        const validReasoningEffort = reasoningEffort === undefined
            || (
                typeof reasoningEffort === 'string'
                && reasoningEffort.trim().length > 0
                && Buffer.byteLength(reasoningEffort) <= 256
            )

        if (
            !binding
            || (custom
                ? !(
                      instance.harness === 'custom' &&
                      this.directory.enrollment(ticket.runnerId)?.location === 'customer' &&
                      binding.customProtocolVersion === 1 &&
                      typeof binding.nativeResumeHandle === 'string' &&
                      binding.nativeResumeHandle.length > 0 &&
                      Buffer.byteLength(binding.nativeResumeHandle) <= 256 &&
                      Array.isArray(binding.supportedOperations) &&
                      binding.supportedOperations.includes('prompt') &&
                      binding.supportedOperations.every(operation => ['prompt', 'steer', 'interrupt', 'mcp'].includes(operation)) &&
                      new Set(binding.supportedOperations).size === binding.supportedOperations.length &&
                      (binding.modelId === undefined || validModelId) &&
                      reasoningEffort === undefined
                  )
                : !validModelId || !validReasoningEffort || binding.customProtocolVersion !== undefined)
        ) {
            if (
                instance.availability === 'starting'
                && ticket.launchExpiresAt > Date.now()
            ) {
                await this.control(
                    ticket.runnerId,
                    {
                        kind: 'renew',
                        target: target(ticket),
                        leaseExpiresAt: leaseExpiresAt(),
                    },
                )

                if (!(await current()))
                    return this.compensate(pk, ticket)
            }

            return instance.availability === 'stopped'
                ? waiting('CONVERSATION_RUNNER_INSTANCE_STOPPED')
                : unknown('CONVERSATION_NATIVE_BINDING_PENDING')
        }

        const routing = await ConversationModelRouting.load(meta, this.adapters.modelProfile)
        const tier = selection.harness === 'custom'
            ? routing.custom(ticket.runnerId, ticket.profileId)
            : binding.modelId
                ? routing.native(binding.modelId, selection.harness)
                : undefined

        // A takeover carries the owner's recovery filter; a helper carries its
        // task's tier band. Either way the verified native model must match
        // before the participant binds.
        const takeoverTiers = intent.takeoverLaunch?.eligibleTierIds
        const tierBand = intent.launchTierBand ?? selection.tierBand
        const ineligibleTier = intent.takeoverLaunch
            ? !!takeoverTiers?.length && (!tier || !takeoverTiers.includes(tier))
            : !!tierBand && !routing.accepts(tier, tierBand)

        if (ineligibleTier) {
            const stopped = await this.stopTicket(ticket, false)

            return stopped.status === 'delivered'
                ? waiting(intent.takeoverLaunch ? 'CONVERSATION_TAKEOVER_TIER_INELIGIBLE' : 'CONVERSATION_HELPER_TIER_INELIGIBLE')
                : stopped
        }

        if (instance.leaseExpiresAt <= Date.now() + controlTimeoutMs) {
            const renewed = await this.control(
                ticket.runnerId,
                {
                    kind: 'renew',
                    target: target(ticket),
                    leaseExpiresAt: leaseExpiresAt(),
                },
            )

            if (!(await current()))
                return this.compensate(pk, ticket)

            if (
                !renewed.ok
                || !renewed.instance
                || !belongs(ticket, renewed.instance)
                || renewed.instance.leaseExpiresAt <= Date.now()
            )
                return unknown('CONVERSATION_NATIVE_BINDING_PENDING')

            if (!sameBilling(ticket, renewed.instance))
                return this.stopBillingMismatch(ticket)
        }

        const bound = await this.control(
            ticket.runnerId,
            {
                kind: 'bind',
                target: target(ticket),
                binding,
            },
        )
        const beforeCommit = await current()

        if (!beforeCommit)
            return this.compensate(pk, ticket)

        if (
            !bound.ok
            || !bound.instance
            || !belongs(ticket, bound.instance)
            || bound.instance.availability !== 'ready'
            || bound.instance.leaseExpiresAt <= Date.now()
        )
            return unknown('CONVERSATION_NATIVE_BINDING_PENDING')

        if (!sameBilling(ticket, bound.instance))
            return this.stopBillingMismatch(ticket)

        const nativeDelegation = nativeSubagents === undefined
            ? undefined
            : verifiedNativeDelegation(binding.nativeDelegation, nativeSubagents)
        const record: BoundRunnerParticipant = {
            ...scope,
            runnerId: ticket.runnerId,
            profileId: ticket.profileId,
            customerId,
            userId: ticket.userId,
            account: access.account,
            ...(ticket.profileScope && (selection.harness === 'codex' ? { codexProfileScope:ticket.profileScope } : { claudeProfileScope: ticket.profileScope })),
            billing: {
                source: 'customer',
                authMode: ticket.authMode,
                billingPrincipalId: ticket.billingPrincipalId,
            },
            instanceId: instance.instanceId,
            leaseExpiresAt: bound.instance.leaseExpiresAt,
            fileGrants: isAgentFileGrantSelectionList(ticket.fileGrants) ? ticket.fileGrants : [],
            harness: selection.harness,
            ...(binding.modelId && { modelId: binding.modelId }),
            ...(reasoningEffort && { reasoningEffort }),
            ...(custom && { customProtocolVersion: 1 }),
            supportedOperations: binding.supportedOperations,
            ...(nativeDelegation && { nativeDelegation }),
            ...(binding.nativeResumeHandle && { nativeResumeHandle: binding.nativeResumeHandle }),
            ...(tier && { modelClass: tier }),
        }

        try {
            await this.repository.commit([
                ...access.fences,
                this.metaCheck(pk, beforeCommit),
                {
                    type: 'check',
                    tableName: this.repository.tableName,
                    key: {
                        pk,
                        sk: stoppedKey(ticket),
                    },
                    conditionExpression: 'attribute_not_exists(#pk)',
                    expressionAttributeNames: { '#pk': 'pk' },
                },
                this.repository.replace(
                    pk,
                    bindingKey(scope),
                    record,
                ),
                this.repository.replace(
                    `RUNNER_INSTANCES#${ticket.runnerId}`,
                    `INSTANCE#${instance.instanceId}`,
                    record,
                ),
            ])
        } catch (error) {
            if (!isTransactionConditionalCheckFailure(error))
                throw error

            if (await this.repository.read(
                pk,
                stoppedKey(ticket),
            ))
                return waiting('CONVERSATION_RUNNER_INSTANCE_STOPPED')

            return (await current()) ? unknown('CONVERSATION_LAUNCH_COMMIT_RETRY') : this.compensate(pk, ticket)
        }

        const ack = await this.adapters.service().sessions.command(
            {
                protocolVersion: 1,
                workspaceId: scope.workspaceId,
                conversationAssetId: scope.conversationAssetId,
                sessionGeneration: scope.sessionGeneration,
                commandId: `ready_${ticket.launchRequestId}`,
                command: {
                    kind: 'reconnect',
                    participantId: scope.participantId,
                },
            },
            {
                kind: 'participant',
                userId: ticket.userId,
                participantId: scope.participantId,
                ownerId: instance.instanceId,
            },
        )

        if (!(await this.openMeta(
            pk,
            scope,
            selection.parentParticipantId,
            {
                ...intent,
                takeoverLaunch: undefined,
            },
        )))
            return this.compensate(pk, ticket)

        return ack.status === 'rejected' ? waiting(ack.error.code) : { status: 'delivered' }
    }

    private completedTakeover = async (
        pk: string,
        scope: ConversationParticipantBindingScope,
        parentParticipantId: string,
        intent: LaunchIntent,
        ticket: Ticket,
    ): Promise<boolean> => {
        if (!(await this.openMeta(
            pk,
            scope,
            parentParticipantId,
            {
                ...intent,
                takeoverLaunch: undefined,
            },
        )))
            return false

        const [participant, binding] = await Promise.all([
            this.repository.read<ConversationParticipant>(
                pk,
                conversationSessionKeys.participant(scope.participantId),
            ),
            this.repository.read<BoundRunnerParticipant>(
                pk,
                bindingKey(scope),
            ),
        ])

        return participant?.state === 'available' && binding?.instanceId === instanceIdFor(ticket)
    }

    private openMeta = async (
        pk: string,
        scope: ConversationParticipantBindingScope,
        parentParticipantId: string,
        intent: LaunchIntent,
    ): Promise<ConversationMeta | undefined> => {
        const current = await this.repository.read<ConversationMeta>(pk, 'META')

        if (
            !current
            || current.workspaceId !== scope.workspaceId
            || !isConversationGenerationOpen(current, scope.sessionGeneration)
            || !(await isConversationParticipantTreeOpen(
                this.repository,
                pk,
                current,
                scope.participantId,
            ))
        )
            return undefined

        const participant = await this.repository.read<ConversationParticipant>(
            pk,
            conversationSessionKeys.participant(scope.participantId),
        )

        if (
            !participant
            || participant.sessionGeneration !== scope.sessionGeneration
            || ['terminating', 'terminated'].includes(participant.state)
        )
            return undefined

        const takeover = intent.takeoverLaunch

        if (takeover) {
            const session = conversationSessionState(current)

            if (
                current.ownerUserId !== intent.actorUserId
                || session.leadParticipantId !== parentParticipantId
                || session.leadRevision !== takeover.leadRevision
            )
                return undefined
        }

        return current
    }

    // Counts spawn edges from the participant up to one with no recorded
    // spawner. The walk stops once it passes `limit`, which is all a depth
    // check needs, and on a repeated participant.
    private spawnLevel = async (
        pk: string,
        participantId: string,
        limit: number,
    ): Promise<number> => {
        const visited = new Set<string>()
        let current: string | undefined = participantId

        while (
            current
            && !visited.has(current)
            && visited.size <= limit
        ) {
            visited.add(current)
            const participant: ConversationParticipant | undefined = await this.repository.read<ConversationParticipant>(
                pk,
                conversationSessionKeys.participant(current),
            )
            current = participant?.spawnedBy?.participantId
        }

        return visited.size - 1
    }

    private selectProfile = async (
        meta: ConversationMeta,
        scope: ConversationParticipantBindingScope,
        selection: ChildCommand,
        preferences: AccountAgentOrchestration,
        customerId: string,
        delegated: boolean,
        intent: LaunchIntent,
        saved?: Ticket,
    ): Promise<ProfileChoice | string> => {
        const takeover = intent.takeoverLaunch
        const grantId = takeover?.grantId ?? saved?.grantId
        const needsAuthority = delegated
            || !!takeover
            || !!grantId
        const named = selection.runnerId
            && selection.profileId
            ? {
                runnerId: selection.runnerId,
                profileId: selection.profileId,
            }
            : undefined

        if (
            !named
            && (selection.runnerId || selection.profileId)
        )
            return 'CONVERSATION_RUNNER_PROFILE_UNAVAILABLE'

        // A saved reservation keeps the profile and authority it was reserved
        // under, so a redelivery cannot switch to a different allowance.
        const pinned = saved ?? named
        const matchesPinned = (profile: AgentHelperLaunchProfile): boolean => !pinned || profileKey(profile) === profileKey(pinned)
        const grants = saved?.teamLaunch
            ? []
            : preferences.launchGrants.filter(
                grant => (
                    grant.purpose === (takeover ? 'takeover' : 'delegate')
                    && grant.parentParticipantId === selection.parentParticipantId
                    && sameAgentOrchestrationSession(grant, scope)
                    && matchesPinned(grant)
                    && (!grantId || grant.grantId === grantId)
                ),
            )
        // The account policy only authorizes agent-initiated helpers. It never
        // stands in for a takeover grant or for a reservation made under one.
        const teamProfiles = delegated
            && !takeover
            && !grantId
            ? (preferences.helperLaunch?.authorizedProfiles ?? []).filter(matchesPinned)
            : []

        let candidates: ProfileTarget[]

        if (needsAuthority) {
            const team = new Set(
                teamProfiles.map(profileKey),
            )
            candidates = [
                ...teamProfiles.map(
                    profile => ({
                        runnerId: profile.runnerId,
                        profileId: profile.profileId,
                        team: true as const,
                    }),
                ),
                ...grants.filter(
                    grant => !team.has(
                        profileKey(grant),
                    ),
                ).map(
                    grant => ({
                        runnerId: grant.runnerId,
                        profileId: grant.profileId,
                        grant,
                    }),
                ),
            ]

            if (!candidates.length)
                return 'CONVERSATION_HELPER_LAUNCH_GRANT_REQUIRED'
        } else if (pinned)
            candidates = [{
                runnerId: pinned.runnerId,
                profileId: pinned.profileId,
            }]
        else {
            const placement = resolveAccountAgentOrchestration(preferences, scope).placement

            if (!placement)
                return 'CONVERSATION_LAUNCH_LOCATION_REQUIRED'

            candidates = this.directory.listEnrolledProfiles(customerId).filter(candidate => candidate.location === placement)
        }

        if (!candidates.length)
            return 'CONVERSATION_RUNNER_PROFILE_UNAVAILABLE'

        const options = await Promise.all(
            candidates.map(async candidate => {
                const inventory = await this.directory.inventory(candidate.runnerId, customerId)
                const profile = inventory?.profiles.find(
                    profile => profile.profileId === candidate.profileId && profile.harness === selection.harness,
                )

                if (!inventory) {
                    const enrollment = this.directory.enrollment(candidate.runnerId)

                    return enrollment?.location === 'lixpi-hosted'
                        && enrollment.profileIds.includes(candidate.profileId)
                        ? 'CONVERSATION_HOSTED_RUNNER_CAPACITY_UNAVAILABLE'
                        : 'CONVERSATION_RUNNER_PROFILE_UNAVAILABLE'
                }

                if (
                    !profile
                    || (profile.harness === 'custom' && (inventory.location !== 'customer' || this.directory.enrollment(candidate.runnerId)?.location !== 'customer'))
                )
                    return 'CONVERSATION_RUNNER_PROFILE_UNAVAILABLE'

                const fileGrants = selection.fileGrants ?? []

                if (
                    fileGrants.length
                    && (inventory.location !== 'customer' || !fileGrants.every(
                        grant => profile.fileResources?.some(resource => allowsAgentFileGrant(resource, grant)),
                    ))
                )
                    return 'CONVERSATION_FILE_GRANT_UNAVAILABLE'

                const settings = resolveAccountAgentOrchestration(
                    preferences,
                    {
                        ...scope,
                        ...candidate,
                    },
                )

                if (
                    !selection.runnerId
                    && !candidate.grant
                    && !candidate.team
                    && settings.placement !== inventory.location
                )
                    return 'CONVERSATION_LAUNCH_LOCATION_REQUIRED'

                if (
                    selection.expectedAuthMode !== undefined
                    && selection.expectedAuthMode !== settings.authMode
                )
                    return 'CONVERSATION_AUTH_MODE_CHANGED'

                const enrollment = this.directory.enrollment(candidate.runnerId)
                const claudeCustomerSignIn = !!process.env.STAGE
                    && allowsLocalClaudeRunner(enrollment, 'claude-customer-sign-in')
                    && enrollment?.customerId === customerId
                    && profile.owner === 'customer'
                    && !delegated
                    && !takeover

                if (settings.authMode === 'lixpi-metered')
                    return 'CONVERSATION_NATIVE_METERING_UNAVAILABLE'

                if (
                    !settings.authMode
                    || !supportsAgentRunnerAuthMode(
                        selection.harness,
                        settings.authMode,
                        claudeCustomerSignIn,
                    )
                    || !profile.authModes?.includes(settings.authMode)
                    || (saved && saved.authMode !== settings.authMode)
                )
                    return 'CONVERSATION_AUTH_MODE_UNAVAILABLE'

                if (
                    !saved
                    && (!inventory.accepting || !inventory.freeSlots)
                )
                    return inventory.location === 'lixpi-hosted'
                        ? 'CONVERSATION_HOSTED_RUNNER_CAPACITY_UNAVAILABLE'
                        : 'CONVERSATION_RUNNER_CAPACITY_UNAVAILABLE'

                return {
                    ...candidate,
                    authMode: settings.authMode,
                    ...(profile.codexSettingsSignIn && { codexSettingsSignIn:true as const }),
                    freeSlots: inventory.freeSlots,
                }
            }),
        )
        const approved = options.filter(option => typeof option !== 'string')

        // A person picks among several profiles in the launch picker. An agent
        // that named no profile leaves the choice to Lixpi.
        if (
            approved.length > 1
            && !(delegated && !takeover && !pinned)
        )
            return 'CONVERSATION_RUNNER_PROFILE_SELECTION_REQUIRED'

        if (approved.length) {
            const {
                freeSlots: _freeSlots,
                ...choice
            } = preferredOption(await this.prioritizedProfiles(
                meta,
                selection.harness,
                approved,
            ))

            return choice
        }

        const reasons = new Set(options)

        return reasons.size === 1
            && typeof options[0] === 'string'
            ? options[0]
            : 'CONVERSATION_RUNNER_PROFILE_UNAVAILABLE'
    }

    private async prioritizedProfiles<T extends ProfileTarget & { authMode: AgentOrchestrationAuthMode }>(
        meta: ConversationMeta,
        harness: ConversationParticipantHarness,
        profiles: T[],
    ): Promise<T[]> {
        const routing = await ConversationModelRouting.load(meta, this.adapters.modelProfile)
        const ranked = profiles.map(
            profile => ({
                profile,
                rank: routing.rank({
                    ...profile,
                    harness,
                }),
            }),
        )
        const earliest = Math.min(...ranked.map(entry => entry.rank))

        return ranked.filter(entry => entry.rank === earliest).map(entry => entry.profile)
    }

    private reserve = async (
        pk: string,
        meta: ConversationMeta,
        ticket: Ticket,
        revision: number,
        fences: TransactOperation[],
        grant?: AgentHelperLaunchGrant,
        team?: TeamAllowance,
    ): Promise<Outcome | undefined> => {
        const operations: TransactOperation[] = [
            ...fences,
            this.metaCheck(pk, meta),
            {
                type: 'check',
                tableName: getDynamoDbTableStageName(
                    'USERS',
                    process.env.ORG_NAME!,
                    process.env.STAGE!,
                ),
                key: { userId: ticket.userId },
                conditionExpression: '#prefs.#rev = :r',
                expressionAttributeNames: {
                    '#prefs': 'agentOrchestrationPreferences',
                    '#rev': 'revision',
                },
                expressionAttributeValues: { ':r': revision },
            },
            this.repository.put(
                pk,
                agentRunnerLaunchKey(ticket),
                ticket,
            ),
        ]

        if (grant) {
            const key = `LAUNCH_ALLOWANCE#${ticket.sessionGeneration}#${fingerprint([ticket.customerId, grant.grantId])}`
            const used = await this.repository.read<{ revision: number }>(pk, key)

            if ((used?.revision ?? 0) >= grant.maxLaunches)
                return waiting('CONVERSATION_LAUNCH_ALLOWANCE_EXHAUSTED')

            operations.push(
                this.repository.put(
                    pk,
                    key,
                    { revision: (used?.revision ?? 0) + 1 },
                    used?.revision,
                ),
            )
        }

        // Every agent-initiated helper counts, including those a session
        // grant authorized, even while no limit is set. A limit set later in
        // the session then applies to the launches already made.
        if (team) {
            if (team.ownerId !== ticket.userId)
                operations.push({
                    type: 'check',
                    tableName: getDynamoDbTableStageName(
                        'USERS',
                        process.env.ORG_NAME!,
                        process.env.STAGE!,
                    ),
                    key: { userId: team.ownerId },
                    conditionExpression: team.ownerRevision === undefined ? 'attribute_not_exists(#prefs.#rev)' : '#prefs.#rev = :rev',
                    expressionAttributeNames: {
                        '#prefs': 'agentOrchestrationPreferences',
                        '#rev': 'revision',
                    },
                    ...(team.ownerRevision !== undefined && { expressionAttributeValues: { ':rev': team.ownerRevision } }),
                })

            const key = helperLaunchesKey(ticket)
            const used = await this.repository.read<{ revision: number }>(pk, key)

            if (exhaustsAgentHelperLaunches(team.policy, used?.revision ?? 0))
                return waiting('CONVERSATION_HELPER_LAUNCH_LIMIT_REACHED')

            operations.push(
                this.repository.put(
                    pk,
                    key,
                    { revision: (used?.revision ?? 0) + 1 },
                    used?.revision,
                ),
            )
        }

        try {
            await this.repository.commit(operations)

            return undefined
        } catch (error) {
            if (!isTransactionConditionalCheckFailure(error))
                throw error

            return unknown('CONVERSATION_LAUNCH_RESERVATION_RETRY')
        }
    }

    async restartNative(
        binding: BoundRunnerParticipant,
        harness: WorkspaceNativeHarness,
        restartEpoch: number,
        nativeSubagents: boolean,
        interruptActive = false,
    ): Promise<{
        ready: boolean
        quiesced?: boolean
    }> {
        const pk = conversationPartition(binding.organizationId, binding.conversationAssetId)
        const ticket = await this.repository.read<Ticket>(
            pk,
            agentRunnerLaunchKey(binding),
        )

        if (
            !ticket
            || ticket.runnerId !== binding.runnerId
            || instanceIdFor(ticket) !== binding.instanceId
            || binding.harness !== harness
            || !binding.nativeResumeHandle
        )
            return { ready: false }

        const reply = await this.control(
            binding.runnerId,
            {
                kind: 'restart-native',
                target: target(ticket),
                restartEpoch,
                nativeSubagents,
                ...(interruptActive && { interruptActive: true }),
            },
        )
        const instance = reply.instance

        if (
            !reply.ok
            || !instance
            || instance.restartEpoch !== restartEpoch
            || instance.harness !== harness
            || !belongs(ticket, instance)
            || !sameBilling(ticket, instance)
        )
            return { ready: false }

        const quiesced = interruptActive
            && instance.restartQuiesced === true
            && !!instance.restartContainerId
            && instance.restartResumeHandle === binding.nativeResumeHandle

        if (
            instance.availability !== 'ready'
            || instance.nativeBinding?.nativeResumeHandle !== binding.nativeResumeHandle
        )
            return {
                ready: false,
                quiesced,
            }

        const delegation = verifiedNativeDelegation(instance.nativeBinding?.nativeDelegation, nativeSubagents)

        if (!delegation?.effectiveMode)
            return {
                ready: false,
                quiesced,
            }

        const operations: TransactOperation[] = [
            {
                pk,
                sk: bindingKey(binding),
            },
            {
                pk: `RUNNER_INSTANCES#${binding.runnerId}`,
                sk: `INSTANCE#${binding.instanceId}`,
            },
        ].map(
            key => ({
                type: 'update',
                tableName: this.repository.tableName,
                key,
                conditionExpression: '#instance = :instance AND #resume = :resume AND (attribute_not_exists(#epoch) OR #epoch <= :epoch)',
                updateExpression: 'SET #delegation = :delegation, #epoch = :epoch',
                expressionAttributeNames: {
                    '#instance': 'instanceId',
                    '#resume': 'nativeResumeHandle',
                    '#epoch': 'nativeRestartEpoch',
                    '#delegation': 'nativeDelegation',
                },
                expressionAttributeValues: {
                    ':instance': binding.instanceId,
                    ':resume': binding.nativeResumeHandle,
                    ':epoch': restartEpoch,
                    ':delegation': delegation,
                },
            }),
        )

        try {
            await this.repository.commit(operations)
        } catch (error) {
            if (isTransactionConditionalCheckFailure(error))
                return {
                    ready: false,
                    quiesced,
                }

            throw error
        }

        return {
            ready: true,
            quiesced,
        }
    }

    async stopInstance(
        scope: ConversationParticipantBindingScope,
        clearState: boolean,
        expected?: {
            runnerId: string
            instanceId: string
        },
    ): Promise<Outcome> {
        const pk = conversationPartition(scope.organizationId, scope.conversationAssetId)
        const ticket = await this.repository.read<Ticket>(
            pk,
            agentRunnerLaunchKey(scope),
        )

        if (
            expected
            && (!ticket || ticket.runnerId !== expected.runnerId || target(ticket).instanceId !== expected.instanceId)
        )
            return unknown('CONVERSATION_STOP_BINDING_CHANGED')

        if (!ticket)
            return { status: 'delivered' }

        const stopped = await this.stopTicket(ticket, clearState)

        if (
            stopped.status === 'delivered'
            && !clearState
            && ticket.fileGrants?.length
        )
            await this.adapters.fileLocks?.observeRunner(
                pk,
                {
                    runnerId: ticket.runnerId,
                    target: target(ticket),
                },
            ).catch(() => undefined)

        return stopped
    }

    private stopForMissingClaudeSignIn = async (ticket: Ticket): Promise<Outcome> => {
        const stopped = await this.stopTicket(
            ticket,
            false,
            CLAUDE_SIGN_IN_REQUIRED,
        )

        return stopped.status === 'delivered' ? waiting(CLAUDE_SIGN_IN_REQUIRED) : stopped
    }

    private stopBillingMismatch = async (ticket: Ticket): Promise<Outcome> => {
        const stopped = await this.stopTicket(ticket, false)

        return stopped.status === 'delivered' ? waiting('CONVERSATION_NATIVE_AUTHENTICATION_MISMATCH') : stopped
    }

    private compensate = async (
        pk: string,
        ticket: Ticket,
    ): Promise<Outcome> => {
        const current = await this.repository.read<ConversationMeta>(pk, 'META')
        const clearState = !current || current.sessionClearRequestedAt !== undefined
        const result = await this.stopTicket(ticket, clearState)

        return result.status === 'delivered' ? closed() : result
    }

    private stopTicket = async (
        ticket: Ticket,
        clearState: boolean,
        reason?: typeof CLAUDE_SIGN_IN_REQUIRED,
    ): Promise<Outcome> => {
        const identity = target(ticket)
        const reply = await this.control(
            ticket.runnerId,
            {
                kind: 'stop',
                target: identity,
                clearState,
                cancellation: {
                    launchRequestId: ticket.launchRequestId,
                    launchExpiresAt: ticket.launchExpiresAt ?? 0,
                },
            },
        )
        const confirmed = reply.ok
            && (
            (reply.instance && belongs(ticket, reply.instance) && reply.instance.availability === 'stopped')
            || (reply.cancellation?.launchRequestId === ticket.launchRequestId && sameTarget(identity, reply.cancellation.target))
        )

        if (!confirmed)
            return unknown('CONVERSATION_STOP_UNCONFIRMED')

        const removeBinding = (
            pk: string,
            sk: string,
        ): TransactOperation => ({
            ...this.repository.remove(pk, sk),
            conditionExpression: 'attribute_not_exists(#instance) OR #instance = :instance',
            expressionAttributeNames: { '#instance': 'instanceId' },
            expressionAttributeValues: { ':instance': identity.instanceId },
        })

        const pk = conversationPartition(ticket.organizationId, ticket.conversationAssetId)

        try {
            await this.repository.commit([
                {
                    type: 'check',
                    tableName: this.repository.tableName,
                    key: {
                        pk,
                        sk: agentRunnerLaunchKey(ticket),
                    },
                    conditionExpression: '#request = :request',
                    expressionAttributeNames: { '#request': 'launchRequestId' },
                    expressionAttributeValues: { ':request': ticket.launchRequestId },
                },
                this.repository.replace(
                    pk,
                    stoppedKey(ticket),
                    {
                        instanceId: identity.instanceId,
                        ...(reason && { reason }),
                    },
                ),
                removeBinding(
                    pk,
                    bindingKey(ticket),
                ),
                removeBinding(`RUNNER_INSTANCES#${ticket.runnerId}`, `INSTANCE#${identity.instanceId}`),
            ])
        } catch (error) {
            if (!isTransactionConditionalCheckFailure(error))
                throw error

            return (await this.repository.read(
                pk,
                agentRunnerLaunchKey(ticket),
            ))
                ? unknown('CONVERSATION_STOP_BINDING_CHANGED')
                : { status: 'delivered' }
        }

        return { status: 'delivered' }
    }

    private metaCheck(
        pk: string,
        meta: ConversationMeta,
    ): TransactOperation {
        return {
            type: 'check',
            tableName: this.repository.tableName,
            key: {
                pk,
                sk: 'META',
            },
            conditionExpression: '#rev = :rev',
            expressionAttributeNames: { '#rev': 'revision' },
            expressionAttributeValues: { ':rev': meta.revision },
        }
    }

    private async control(
        runnerId: string,
        payload: object,
    ): Promise<ControlReply> {
        try {
            const reply = await this.transport.request<object, ControlReply>(
                `conversation.runner.${Buffer.from(runnerId).toString('hex')}.control`,
                payload,
                controlTimeoutMs,
            )

            if (reply)
                return reply
        } catch {
            // A lost reply does not prove that the runner rejected the request.
        }

        return {
            ok: false,
            responseLost: true,
        }
    }
}
