import {
    createHash,
    randomUUID,
} from 'node:crypto'
import {
    type AgentModelConfigurationProfile,
    type WorkspaceAgentConfigurationCancelRequest,
    type WorkspaceAgentConfigurationDecideRequest,
    type WorkspaceAgentConfigurationObstacle,
    type WorkspaceAgentConfigurationPending,
    type WorkspaceAgentConfigurationResult,
    type WorkspaceAgentConfigurationState,
    type WorkspaceAgentConfigurationUpdateRequest,
    type WorkspaceAgentLead,
    type WorkspaceAgentLeadOption,
    type WorkspaceAgentSettings,
} from '@lixpi/constants'
import {
    isTransactionConditionalCheckFailure,
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
    conversationDueKey,
    conversationDuePartition,
    conversationWorkspacePartition,
    type ConversationDispatch,
    type ConversationRepository,
} from './conversation-repository.ts'

export const workspaceAgentConfigurationKey = 'AGENT_CONFIGURATION'
const maximumDisplayedObstacles = 30
const retryDelayMs = 2_000
const accountDefault = { kind: 'account-default' } as const

export const defaultWorkspaceAgentSettings: WorkspaceAgentSettings = {
    lead: { harnessId: 'lixpi' },
    modelRouting: accountDefault,
    nativeSubagents: {
        codex: false,
        'claude-code': false,
    },
}

type Address = {
    organizationId: string
    workspaceId: string
}

export type WorkspaceAgentConfigurationAccess = Address & {
    ownerUserId: string
    userId: string
    createdAt: number
    canEdit: boolean
    fences: TransactOperation[]
    account?: ConversationDispatch['account']
}

export type WorkspaceStoredAgentConfigurationPending = Omit<WorkspaceAgentConfigurationPending, 'canCancel' | 'blockedReason'> & {
    requestedBy: string
    profileOwner?: string
    leadOwner?: string
    observedObstacleIds?: string[]
    applicationEpoch?: number
    authorizationExpiresAt?: number
    interruptConsent?: number
}

export type WorkspaceAgentConfigurationRecord = {
    revision: number
    applied: WorkspaceAgentConfigurationState['applied']
    appliedRevision: number
    modelProfileOwner?: string
    leadProfileOwner?: string
    pending?: StoredPending
    admissionFence?: string
    dispatchJobId?: string
}

type Access = WorkspaceAgentConfigurationAccess
type StoredPending = WorkspaceStoredAgentConfigurationPending

type ConfigurationPorts = {
    authorize: (
        workspaceId: string,
        userId: string,
        write: boolean,
    ) => Promise<Access>
    profile: (
        userId: string,
        id?: string,
    ) => Promise<AgentModelConfigurationProfile | undefined>
    profiles: (userId: string) => Promise<WorkspaceAgentConfigurationState['modelProfileOptions']>
    leads: (access: Access) => Promise<WorkspaceAgentLeadOption[]>
    scan: (
        access: Access,
        changeId: string,
    ) => Promise<WorkspaceAgentConfigurationObstacle[]>
    interrupt: (
        access: Access,
        pending: StoredPending,
        obstacles: WorkspaceAgentConfigurationObstacle[],
    ) => Promise<void>
    apply: (
        access: Access,
        record: WorkspaceAgentConfigurationRecord,
        pending: StoredPending,
    ) => Promise<boolean>
    nativeStatus: (access: Access) => Promise<WorkspaceAgentConfigurationState['nativeSubagentStatus']>
    schedule: (dueAt: number) => void
    now?: () => number
    createId?: () => string
}

const fingerprint = (value: unknown) => createHash('sha256').update(
    JSON.stringify(value),
).digest('hex')

const sameLead = (
    left: WorkspaceAgentLead,
    right: WorkspaceAgentLead,
): boolean => left.harnessId === right.harnessId
    && left.profileId === right.profileId
    && left.runnerId === right.runnerId

const validId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_.:@|-]{1,256}$/u.test(value)

const parseSettings = (input: WorkspaceAgentSettings | undefined): WorkspaceAgentSettings | undefined => {
    if (
        !input
        || (input.compositionApprovalMode !== undefined && !['ask', 'review', 'full'].includes(input.compositionApprovalMode))
        || !input.lead
        || !['lixpi', 'codex', 'claude-code', 'custom'].includes(input.lead.harnessId)
        || (input.lead.profileId !== undefined && !validId(input.lead.profileId))
        || (input.lead.runnerId !== undefined && !validId(input.lead.runnerId))
        || !input.modelRouting
        || !['account-default', 'saved-profile'].includes(input.modelRouting.kind)
        || (input.modelRouting.kind === 'saved-profile' && !validId(input.modelRouting.profileId))
        || typeof input.nativeSubagents?.codex !== 'boolean'
        || typeof input.nativeSubagents?.['claude-code'] !== 'boolean'
    )
        return undefined

    const { lead } = input

    return {
        ...(input.compositionApprovalMode && { compositionApprovalMode: input.compositionApprovalMode }),
        lead: {
            harnessId: lead.harnessId,
            ...(lead.profileId && { profileId: lead.profileId }),
            ...(lead.runnerId && { runnerId: lead.runnerId }),
        },
        modelRouting: input.modelRouting.kind === 'saved-profile'
            ? {
                kind: 'saved-profile',
                profileId: input.modelRouting.profileId,
            }
            : accountDefault,
        nativeSubagents: {
            codex: input.nativeSubagents.codex,
            'claude-code': input.nativeSubagents['claude-code'],
        },
    }
}

export const readWorkspaceAgentConfiguration = async (
    repository: ConversationRepository,
    address: Address,
): Promise<WorkspaceAgentConfigurationRecord | undefined> =>
    await repository.read<WorkspaceAgentConfigurationRecord>(
        conversationWorkspacePartition(address.organizationId, address.workspaceId),
        workspaceAgentConfigurationKey,
    )

export const workspaceAgentAdmissionFence = (
    repository: ConversationRepository,
    address: Address,
    record?: WorkspaceAgentConfigurationRecord,
): TransactOperation => ({
    type: 'check',
    tableName: repository.tableName,
    key: {
        pk: conversationWorkspacePartition(address.organizationId, address.workspaceId),
        sk: workspaceAgentConfigurationKey,
    },
    conditionExpression: record
        ? '#revision = :revision'
        : 'attribute_not_exists(#revision)',
    expressionAttributeNames: { '#revision': 'revision' },
    ...(record ? { expressionAttributeValues: { ':revision': record.revision } } : {}),
})

export const workspaceAgentStartDeferred = (record: WorkspaceAgentConfigurationRecord | undefined): boolean => !!record?.admissionFence && (record.pending?.phase === 'applying'
    || record.pending?.phase === 'interrupting'
    || record.pending?.applicationEpoch !== undefined)

export const workspaceAgentDispatchPartition = (dispatch: ConversationDispatch): string => conversationWorkspacePartition(
    dispatch.organizationId,
    dispatch.workspaceId,
)

const publicProfile = (profile: AgentModelConfigurationProfile | undefined) =>
    profile && {
        id: profile.id,
        name: profile.name,
    }

export class WorkspaceAgentConfiguration {
    private readonly now: () => number
    private readonly createId: () => string

    constructor(
        private readonly repository: ConversationRepository,
        private readonly ports: ConfigurationPorts,
    ) {
        this.now = ports.now ?? Date.now
        this.createId = ports.createId ?? randomUUID
    }

    async read(
        workspaceId: string,
        userId: string,
    ): Promise<WorkspaceAgentConfigurationState> {
        const access = await this.ports.authorize(
            workspaceId,
            userId,
            false,
        )

        const record = await this.load(access)
        const pending = record.pending

        if (
            record.admissionFence
            && pending
            && pending.requestedBy === userId
            && access.canEdit
            && pending.authorizationExpiresAt !== undefined
            && pending.authorizationExpiresAt <= this.now()
            && (access.account?.tokenExpiresAt ?? 0) > this.now()
        )
            await this.persist(
                access,
                record,
                pending,
                record.admissionFence,
                true,
            )

        return await this.state(access, await this.load(access))
    }

    async compositionPolicy(
        workspaceId: string,
        userId: string,
    ) {
        const access = await this.ports.authorize(
            workspaceId,
            userId,
            false,
        )
        const record = await readWorkspaceAgentConfiguration(this.repository, access)

        return {
            workspaceId,
            mode: record?.applied.settings.compositionApprovalMode ?? 'ask',
            revision: record?.revision ?? 0,
            fences: [...access.fences, workspaceAgentAdmissionFence(
                this.repository,
                access,
                record,
            )],
        }
    }

    async update(
        request: WorkspaceAgentConfigurationUpdateRequest,
        userId: string,
        source?: 'workspace-settings',
    ): Promise<WorkspaceAgentConfigurationResult> {
        const access = await this.ports.authorize(
            request.workspaceId,
            userId,
            true,
        )
        const record = await this.load(access)

        if (
            record.revision !== request.expectedRevision
            || record.pending
        )
            return await this.rejected(access, 'WORKSPACE_AGENT_CONFIGURATION_STALE')

        const settings = parseSettings(request.settings)

        if (!settings)
            return await this.rejected(access, 'WORKSPACE_AGENT_CONFIGURATION_INVALID')

        const currentMode = record.applied.settings.compositionApprovalMode
        const nextMode = settings.compositionApprovalMode ?? currentMode

        if (
            currentMode
            && !settings.compositionApprovalMode
        )
            settings.compositionApprovalMode = currentMode

        if (
            nextMode !== currentMode
            && (access.ownerUserId !== userId || source !== 'workspace-settings')
        )
            return await this.rejected(access, 'WORKSPACE_COMPOSITION_POLICY_OWNER_REQUIRED')

        const appliedRouting = record.applied.settings.modelRouting

        // A client may be echoing the effective account default after a saved
        // profile disappeared. Only an explicit reset replaces that reference.
        if (
            request.selectModelRouting !== true
            && settings.modelRouting.kind === 'account-default'
            && appliedRouting.kind === 'saved-profile'
        )
            settings.modelRouting = appliedRouting

        const leadChanged = !sameLead(settings.lead, record.applied.settings.lead)
        const modeChanged = fingerprint(settings.modelRouting) !== fingerprint(appliedRouting)
            || (request.selectModelRouting === true
                && settings.modelRouting.kind === 'saved-profile'
                && record.modelProfileOwner !== userId)
        const profileOwner = modeChanged ? userId : record.modelProfileOwner
        const leadOwner = leadChanged ? userId : record.leadProfileOwner

        if (
            leadChanged
            && !(await this.ports.leads(access)).some(option => option.available && sameLead(option.lead, settings.lead))
        )
            return await this.rejected(access, 'WORKSPACE_AGENT_LEAD_UNAVAILABLE')

        if (
            modeChanged
            && settings.modelRouting.kind === 'saved-profile'
            && (await this.ports.profile(userId, settings.modelRouting.profileId))?.id !== settings.modelRouting.profileId
        )
            return await this.rejected(access, 'WORKSPACE_AGENT_MODEL_PROFILE_UNAVAILABLE')

        if (
            !modeChanged
            && fingerprint(settings) === fingerprint(record.applied.settings)
        )
            return {
                status: 'unchanged',
                state: await this.state(access, record),
            }

        const changeId = this.createId()
        const pending: StoredPending = {
            changeId,
            baseRevision: record.revision,
            settings,
            phase: 'applying',
            requestedBy: userId,
            requestedAt: new Date(
                this.now(),
            ).toISOString(),
            obstacles: [],
            hasMoreObstacles: false,
            obstacleDigest: fingerprint([]),
            ...(profileOwner && { profileOwner }),
            ...(leadOwner && { leadOwner }),
        }

        if (!(await this.persist(
            access,
            record,
            pending,
            changeId,
            true,
        )))
            return await this.rejected(access, 'WORKSPACE_AGENT_CONFIGURATION_STALE')

        return await this.advance(access, changeId)
    }

    async decide(
        request: WorkspaceAgentConfigurationDecideRequest,
        userId: string,
    ): Promise<WorkspaceAgentConfigurationResult> {
        const access = await this.ports.authorize(
            request.workspaceId,
            userId,
            true,
        )
        const record = await this.load(access)
        const { pending } = record

        if (
            record.revision !== request.expectedRevision
            || pending?.changeId !== request.changeId
            || pending.phase !== 'decision-required'
            || pending.obstacleDigest !== request.obstacleDigest
            || (pending.applicationEpoch !== undefined && pending.requestedBy !== userId)
        )
            return await this.rejected(access, 'WORKSPACE_AGENT_CONFIGURATION_STALE')

        if (
            pending.settings.compositionApprovalMode !== record.applied.settings.compositionApprovalMode
            && (access.ownerUserId !== userId || pending.requestedBy !== userId)
        )
            return await this.rejected(access, 'WORKSPACE_COMPOSITION_POLICY_OWNER_REQUIRED')

        if (!['finish-current-work', 'interrupt-and-restart'].includes(request.decision))
            return await this.rejected(access, 'WORKSPACE_AGENT_CONFIGURATION_INVALID')

        const interrupting = request.decision === 'interrupt-and-restart'
        const updated: StoredPending = {
            ...pending,
            requestedBy: userId,
            phase: interrupting ? 'interrupting' : 'draining',
            interruptConsent: interrupting ? record.revision + 1 : undefined,
        }

        if (!(await this.persist(
            access,
            record,
            updated,
            pending.changeId,
            true,
        )))
            return await this.rejected(access, 'WORKSPACE_AGENT_CONFIGURATION_STALE')

        return await this.advance(access, pending.changeId)
    }

    async cancel(
        request: WorkspaceAgentConfigurationCancelRequest,
        userId: string,
    ): Promise<WorkspaceAgentConfigurationResult> {
        const access = await this.ports.authorize(
            request.workspaceId,
            userId,
            true,
        )
        const record = await this.load(access)

        if (
            record.revision !== request.expectedRevision
            || record.pending?.changeId !== request.changeId
            || record.pending.applicationEpoch !== undefined
            || !['decision-required', 'draining'].includes(record.pending.phase)
            || !(await this.persist(access, record))
        )
            return await this.rejected(access, 'WORKSPACE_AGENT_CONFIGURATION_STALE')

        return {
            status: 'unchanged',
            state: await this.state(access, await this.load(access)),
        }
    }

    async dispatch(job: ConversationDispatch): Promise<'done' | { retryAt: number }> {
        const record = await readWorkspaceAgentConfiguration(this.repository, job)

        if (
            record?.admissionFence !== job.turnId
            || record.pending?.requestedBy !== job.userId
            || record.dispatchJobId !== job.jobId
        )
            return 'done'

        const access = await this.ports.authorize(
            job.workspaceId,
            job.userId,
            true,
        )

        if (access.organizationId !== job.organizationId)
            return 'done'

        const result = await this.advance(access, job.turnId)

        return ['scheduled', 'interrupting', 'rejected'].includes(result.status)
            ? { retryAt: this.now() + retryDelayMs }
            : 'done'
    }

    private async advance(
        access: Access,
        changeId: string,
    ): Promise<WorkspaceAgentConfigurationResult> {
        const record = await this.load(access)
        const { pending } = record

        if (
            !pending
            && !record.admissionFence
        )
            return {
                status: 'applied',
                state: await this.state(access, record),
            }

        if (
            record.admissionFence !== changeId
            || pending?.changeId !== changeId
        )
            return await this.rejected(access, 'WORKSPACE_AGENT_CONFIGURATION_STALE')

        if (
            pending.settings.compositionApprovalMode !== record.applied.settings.compositionApprovalMode
            && pending.requestedBy !== access.ownerUserId
        )
            return await this.rejected(access, 'WORKSPACE_COMPOSITION_POLICY_OWNER_REQUIRED')

        const obstacles = (await this.ports.scan(access, changeId)).sort((a, b) => a.id.localeCompare(b.id))
        const ids = obstacles.map(obstacle => obstacle.id)

        if (obstacles.length) {
            const canContinue = pending.phase === 'draining'
            const digest = fingerprint(ids)
            const canInterrupt = pending.phase === 'interrupting'
                && ids.every(id => pending.observedObstacleIds?.includes(id))
            const mustKeepFence = canContinue || pending.applicationEpoch !== undefined

            if (canInterrupt) {
                if (pending.applicationEpoch === undefined) {
                    if (!(await this.persist(
                        access,
                        record,
                        {
                            ...pending,
                            applicationEpoch: record.revision + 1,
                        },
                        changeId,
                    )))
                        return await this.rejected(access, 'WORKSPACE_AGENT_CONFIGURATION_STALE')

                    return await this.advance(access, changeId)
                }

                await this.ports.interrupt(
                    access,
                    pending,
                    obstacles.filter(obstacle => obstacle.canInterrupt),
                )

                return {
                    status: 'interrupting',
                    state: await this.state(access, await this.load(access)),
                }
            }

            const described: StoredPending = {
                ...pending,
                phase: canContinue
                    || (pending.applicationEpoch !== undefined && pending.phase === 'applying')
                    ? pending.phase
                    : 'decision-required',
                obstacles: obstacles.slice(0, maximumDisplayedObstacles),
                hasMoreObstacles: obstacles.length > maximumDisplayedObstacles,
                obstacleDigest: digest,
                observedObstacleIds: ids,
            }

            if (
                digest !== pending.obstacleDigest
                || described.phase !== pending.phase
            ) {
                if (!(await this.persist(
                    access,
                    record,
                    described,
                    mustKeepFence ? changeId : undefined,
                )))
                    return await this.rejected(access, 'WORKSPACE_AGENT_CONFIGURATION_STALE')
            }

            return {
                status: described.phase === 'decision-required' ? 'decision-required' : 'scheduled',
                state: await this.state(access, await this.load(access)),
            }
        }

        if (
            pending.phase !== 'applying'
            || pending.applicationEpoch === undefined
        ) {
            if (!(await this.persist(
                access,
                record,
                {
                    ...pending,
                    phase: 'applying',
                    applicationEpoch: pending.applicationEpoch ?? record.revision + 1,
                    obstacles: [],
                    hasMoreObstacles: false,
                },
                changeId,
            )))
                return await this.rejected(access, 'WORKSPACE_AGENT_CONFIGURATION_STALE')

            return await this.advance(access, changeId)
        }

        if (!(await this.ports.apply(
            access,
            record,
            pending,
        )))
            return {
                status: 'scheduled',
                state: await this.state(access, record),
            }

        if (!(await this.persist(
            access,
            record,
            undefined,
            undefined,
            false,
            pending,
        )))
            return await this.rejected(access, 'WORKSPACE_AGENT_CONFIGURATION_STALE')

        return {
            status: 'applied',
            state: await this.state(access, await this.load(access)),
        }
    }

    private async state(
        access: Access,
        record: WorkspaceAgentConfigurationRecord,
    ): Promise<WorkspaceAgentConfigurationState> {
        const policy = record.applied.settings.modelRouting
        const [leadOptions, modelProfileOptions, defaultProfile, savedProfile, nativeSubagentStatus] = await Promise.all([
            this.ports.leads(access),
            this.ports.profiles(access.userId),
            this.ports.profile(access.ownerUserId),
            policy.kind === 'saved-profile'
                && record.modelProfileOwner
                ? this.ports.profile(record.modelProfileOwner, policy.profileId)
                : undefined,
            this.ports.nativeStatus(access),
        ])
        const profile = policy.kind === 'saved-profile'
            && savedProfile?.id === policy.profileId
            ? savedProfile
            : undefined
        const pending = record.pending

        return {
            protocolVersion: 1,
            workspaceId: access.workspaceId,
            revision: record.revision,
            applied: {
                ...record.applied,
                settings: {
                    ...record.applied.settings,
                    modelRouting: profile ? policy : accountDefault,
                },
            },
            canEdit: access.canEdit,
            canManageCompositionPolicy: access.canEdit && access.ownerUserId === access.userId,
            leadOptions,
            modelProfileOptions,
            nativeSubagentStatus,
            effectiveModelProfile: publicProfile(profile ?? defaultProfile),
            accountDefaultModelProfileId: defaultProfile?.id,
            accountDefaultModelProfileBelongsToViewer: access.ownerUserId === access.userId,
            effectiveModelProfileBelongsToViewer: (profile ? record.modelProfileOwner : access.ownerUserId) === access.userId,
            ...(pending && { pending: {
                changeId: pending.changeId,
                baseRevision: pending.baseRevision,
                settings: pending.settings,
                phase: pending.phase,
                requestedAt: pending.requestedAt,
                obstacles: pending.obstacles,
                hasMoreObstacles: pending.hasMoreObstacles,
                obstacleDigest: pending.obstacleDigest,
                canCancel: pending.applicationEpoch === undefined && ['decision-required', 'draining'].includes(pending.phase),
                ...(record.admissionFence
                    && pending.authorizationExpiresAt !== undefined
                    && pending.authorizationExpiresAt <= this.now()
                    && { blockedReason: 'WORKSPACE_AGENT_CONFIGURATION_AUTHORIZATION_EXPIRED' as const }),
            } }),
        }
    }

    private async load(access: Access): Promise<WorkspaceAgentConfigurationRecord> {
        return (
            await readWorkspaceAgentConfiguration(this.repository, access) ?? {
                revision: 0,
                appliedRevision: 0,
                applied: {
                    settings: defaultWorkspaceAgentSettings,
                    appliedAt: new Date(access.createdAt).toISOString(),
                },
            }
        )
    }

    private async rejected(
        access: Access,
        reason: string,
    ): Promise<WorkspaceAgentConfigurationResult> {
        return {
            status: 'rejected',
            reason,
            state: await this.state(access, await this.load(access)),
        }
    }

    private async persist(
        access: Access,
        previous: WorkspaceAgentConfigurationRecord,
        pending?: StoredPending,
        admissionFence?: string,
        schedule = false,
        applying?: StoredPending,
    ): Promise<boolean> {
        const pk = conversationWorkspacePartition(access.organizationId, access.workspaceId)
        const revision = previous.revision + 1
        const jobId = schedule
            && pending
            ? `${pending.changeId}-${revision}`
            : previous.dispatchJobId
        const next: WorkspaceAgentConfigurationRecord = {
            revision,
            appliedRevision: applying ? revision : previous.appliedRevision,
            applied: applying ? {
                settings: applying.settings,
                appliedAt: new Date(
                    this.now(),
                ).toISOString(),
            } : previous.applied,
            ...(applying?.profileOwner
                ?? previous.modelProfileOwner
                ? { modelProfileOwner: applying?.profileOwner ?? previous.modelProfileOwner }
                : {}),
            ...(applying?.leadOwner
                ?? previous.leadProfileOwner
                ? { leadProfileOwner: applying?.leadOwner ?? previous.leadProfileOwner }
                : {}),
            ...(pending && { pending: {
                ...pending,
                ...(schedule && access.account && { authorizationExpiresAt: access.account.tokenExpiresAt }),
            } }),
            ...(admissionFence && {
                admissionFence,
                ...(jobId && { dispatchJobId: jobId }),
            }),
        }
        const job: ConversationDispatch | undefined = schedule
            && pending
            ? {
                purpose: 'workspace-agent-configuration',
                jobId: jobId!,
                organizationId: access.organizationId,
                workspaceId: access.workspaceId,
                conversationAssetId: access.workspaceId,
                turnId: pending.changeId,
                userId: access.userId,
                dueAt: this.now() + retryDelayMs,
                ...(access.account && { account: access.account }),
            }
            : undefined

        try {
            await this.repository.commit([
                ...access.fences,
                this.repository.put(
                    pk,
                    workspaceAgentConfigurationKey,
                    next,
                    previous.revision || undefined,
                ),
                ...(job ? [
                    this.repository.put(
                        pk,
                        `DISPATCH#${job.jobId}`,
                        job,
                    ),
                    this.repository.put(
                        conversationDuePartition(job.conversationAssetId),
                        conversationDueKey(job),
                        job,
                    ),
                ] : []),
            ])
        } catch (error) {
            if (isTransactionConditionalCheckFailure(error))
                return false

            throw error
        }

        if (job)
            this.ports.schedule(job.dueAt)

        return true
    }
}

export const workspaceNativeRestartKey = (
    generation: number,
    participantId: string,
    attemptId?: string,
): string => `WORKSPACE_NATIVE_RESTART#${generation}#${participantId}${attemptId ? `#${attemptId}` : ''}`

export const workspaceNativeRestartClaimKey = (
    generation: number,
    participantId: string,
    attemptId: string,
): string => `WORKSPACE_NATIVE_RESTART_CLAIM#${generation}#${participantId}#${attemptId}`

export const workspaceNativeRestartIssuedKey = (
    generation: number,
    participantId: string,
): string => `WORKSPACE_NATIVE_RESTART_ISSUED#${generation}#${participantId}`

export type WorkspaceNativeRestartIssued = {
    revision: number
    instanceId: string
    runnerId: string
    nativeResumeHandle: string
    restartEpoch: number
    attemptIds: string[]
}

export const workspaceAgentInterruptFence = (
    repository: ConversationRepository,
    address: Address,
    control: {
        changeId: string
        epoch: number
        consent: number
        userId: string
    },
): TransactOperation => ({
    type: 'check',
    tableName: repository.tableName,
    key: {
        pk: conversationWorkspacePartition(address.organizationId, address.workspaceId),
        sk: workspaceAgentConfigurationKey,
    },
    conditionExpression: '#fence = :change AND #pending.#epoch = :epoch AND #pending.#phase = :phase AND #pending.#consent = :consent AND #pending.#user = :user',
    expressionAttributeNames: {
        '#fence': 'admissionFence',
        '#pending': 'pending',
        '#epoch': 'applicationEpoch',
        '#phase': 'phase',
        '#consent': 'interruptConsent',
        '#user': 'requestedBy',
    },
    expressionAttributeValues: {
        ':change': control.changeId,
        ':epoch': control.epoch,
        ':phase': 'interrupting',
        ':consent': control.consent,
        ':user': control.userId,
    },
})

export type WorkspaceNativeRestartEvidence = {
    instanceId: string
    runnerId: string
    nativeResumeHandle: string
    restartEpoch: number
    confirmedAt: number
}
