import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
    AGENT_CAPABILITY_TIERS,
    authorizesAgentHelperProfile,
    resolveAccountAgentOrchestration,
    type AgentLocalModelDescriptor,
    type ConversationLaunchChoice,
    type AgentHarnessInventoryEntry,
    type AgentOrchestrationSessionScope,
    type AccountAgentOrchestration,
    type AccountPreferencesUpdate,
    type AgentOrchestrationOptions,
    type AgentOrchestrationParticipantScope,
    type AgentOrchestrationProfileScope,
    type AgentOrchestrationRecovery,
} from '@lixpi/constants'
import { AccountRequestContext } from './account-request-context.ts'
import { RunnerAccountIdentity } from './runner-account-identity.ts'

type AccountOrchestrationOptionsPorts = {
    listLocalModels?: (customerId: string) => Promise<AgentLocalModelDescriptor[]>
    readWorkspaceAgentInventory?: (identityKey: string) => Promise<AgentHarnessInventoryEntry[]>
    workspaceAgentRunnerId?: string
    listLiveProfiles?: (customerId: string) => Promise<Array<Omit<ConversationLaunchChoice, 'authMode'> & {
        authModes?: ConversationLaunchChoice['authMode'][]
        owner?: string
        codexSettingsSignIn?: true
        atCapacity?: true
    }>>
    listProfiles: (customerId: string) => AgentOrchestrationOptions['profiles'] | Promise<AgentOrchestrationOptions['profiles']>
    listTiers: () => Promise<AgentOrchestrationOptions['tiers']>
    // The classes of the account's default model profile. Recovery tier
    // choices name these classes.
    readModelClasses?: (userId: string) => Promise<AgentOrchestrationOptions['tiers']>
    authorizeParticipant: (input: {
        scope: AgentOrchestrationParticipantScope
        userId: string
        write: boolean
    }) => Promise<boolean>
}

let configuredPorts: AccountOrchestrationOptionsPorts | undefined

export const configureAccountOrchestrationOptions = (ports: AccountOrchestrationOptionsPorts): void => void (configuredPorts = ports)

export const getAgentRunnerCustomerId = (identityKey: string): string => createHash('sha256').update(identityKey, 'utf8').digest('hex')

export const getAgentRunnerClaudeProfileScope = (
    stage: string,
    identityKey: string,
): string =>
    // Keep the existing Settings allocation after moving terminal ownership into the runner.
    createHash('sha256')
        .update(
            JSON.stringify(['desktop-claude', stage, identityKey]),
        )
        .digest('hex')

const currentCustomerId = (userId?: string): string | undefined => {
    const account = RunnerAccountIdentity.current() ?? AccountRequestContext.current()?.account

    return account
        && (userId === undefined || account.subject === userId)
        ? getAgentRunnerCustomerId(account.identityKey)
        : undefined
}

export const readAccountConversationLocalModels = async (): Promise<AgentLocalModelDescriptor[]> => {
    const customerId = currentCustomerId()

    if (
        !customerId
        || !configuredPorts?.listLocalModels
    )
        return []

    const models = await configuredPorts.listLocalModels(customerId)
    AccountRequestContext.assertActive()

    return models
}

export const readAccountWorkspaceAgentInventory = async (): Promise<AgentHarnessInventoryEntry[]> => {
    const identityKey = (RunnerAccountIdentity.current() ?? AccountRequestContext.current()?.account)?.identityKey

    if (
        !identityKey
        || !configuredPorts?.readWorkspaceAgentInventory
    )
        return []

    const inventory = await configuredPorts.readWorkspaceAgentInventory(identityKey)
    AccountRequestContext.assertActive()

    return inventory
}

const readTiers = async (userId?: string): Promise<AgentOrchestrationOptions['tiers']> => {
    if (
        userId
        && configuredPorts?.readModelClasses
    )
        return await configuredPorts.readModelClasses(userId)

    try {
        const tiers = (await configuredPorts?.listTiers()) ?? []

        return tiers.filter(tier => AGENT_CAPABILITY_TIERS.some(known => known.id === tier.id))
    } catch {
        return []
    }
}
export const readAccountOrchestrationOptions = async (userId?: string): Promise<AgentOrchestrationOptions> => {
    const customerId = currentCustomerId(userId)
    const enrolled = customerId
        && configuredPorts
        ? await configuredPorts.listProfiles(customerId)
        : []
    const live = customerId ? ((await configuredPorts?.listLiveProfiles?.(customerId)) ?? []) : []
    const profiles = enrolled.map(profile => {
        const matching = live.find(candidate => candidate.runnerId === profile.runnerId && candidate.profileId === profile.profileId)

        return matching?.fileResources?.length ? {
            ...profile,
            fileResources: matching.fileResources,
        } : profile
    })

    return {
        enrollmentAvailable: Boolean(customerId && configuredPorts),
        profiles,
        tiers: await readTiers(userId),
    }
}

const runnerProfileKey = (
    runnerId: string,
    profileId: string,
): string => JSON.stringify([runnerId, profileId])

// A model profile may assign a model only to a customer runner profile this
// account currently enrolls. Callers pass only new or changed assignments, so
// an unenrolled runner never blocks unrelated edits.
export const assertEnrolledCustomerRunnerProfiles = async (profiles: Array<Omit<AgentOrchestrationProfileScope, 'kind'>>): Promise<void> => {
    if (!profiles.length)
        return

    const customerId = currentCustomerId()

    if (
        !customerId
        || !configuredPorts
    )
        throw new Error('ACCOUNT_RUNNER_ENROLLMENT_UNAVAILABLE')

    const available = await configuredPorts.listProfiles(customerId)
    AccountRequestContext.assertActive()
    const enrolled = new Set(
        available.filter(profile => profile.location === 'customer').map(profile => runnerProfileKey(profile.runnerId, profile.profileId)),
    )

    if (profiles.some(
        profile => !enrolled.has(
            runnerProfileKey(profile.runnerId, profile.profileId),
        ),
    ))
        throw new Error('ACCOUNT_RUNNER_PROFILE_UNAVAILABLE')
}

const unmatchedTiers = (
    recovery: AgentOrchestrationRecovery | undefined,
    previous: AgentOrchestrationRecovery | undefined,
): string[] => {
    if (recovery?.onLeadLoss !== 'takeover')
        return []

    const original = previous?.onLeadLoss === 'takeover' ? previous.eligibleTierIds : []

    return (recovery.eligibleTierIds ?? []).filter(id => !original?.includes(id))
}

export const validateAccountOrchestrationUpdate = async (
    update: NonNullable<AccountPreferencesUpdate['orchestration']>,
    previous: AccountAgentOrchestration | undefined,
    userId: string,
): Promise<void> => {
    if (update.baseRevision !== (previous?.revision ?? 0))
        throw new Error('ACCOUNT_ORCHESTRATION_PREFERENCES_STALE')

    const changedProfiles = new Set<string>()
    const participantChecks = new Map<string, {
        scope: AgentOrchestrationParticipantScope
        write: boolean
    }>()
    const addedTiers = new Set(
        unmatchedTiers(update.defaults.recovery, previous?.defaults.recovery),
    )
    const profileKey = (
        runnerId: string,
        profileId: string,
    ) => JSON.stringify([runnerId, profileId])

    for (const entry of update.overrides) {
        const original = previous?.overrides.find(candidate => isDeepStrictEqual(candidate.scope, entry.scope))

        if (isDeepStrictEqual(entry, original))
            continue

        for (const id of unmatchedTiers(entry.preferences.recovery, original?.preferences.recovery))
            addedTiers.add(id)

        if (entry.scope.kind === 'profile')
            changedProfiles.add(
                profileKey(entry.scope.runnerId, entry.scope.profileId),
            )
        else
            participantChecks.set(
                JSON.stringify(entry.scope),
                {
                    scope: entry.scope,
                    write: false,
                },
            )
    }

    for (const grant of update.launchGrants) {
        const original = previous?.launchGrants.find(candidate => candidate.grantId === grant.grantId)

        if (isDeepStrictEqual(grant, original))
            continue

        if (
            original
            && !isDeepStrictEqual(
                {
                    ...original,
                    maxLaunches: grant.maxLaunches,
                },
                grant,
            )
        )
            throw new Error('ACCOUNT_LAUNCH_GRANT_SCOPE_CHANGED')

        const scope: AgentOrchestrationParticipantScope = {
            kind: 'participant',
            organizationId: grant.organizationId,
            workspaceId: grant.workspaceId,
            conversationAssetId: grant.conversationAssetId,
            sessionGeneration: grant.sessionGeneration,
            participantId: grant.parentParticipantId,
        }
        changedProfiles.add(
            profileKey(grant.runnerId, grant.profileId),
        )
        participantChecks.set(
            JSON.stringify(scope),
            {
                scope,
                write: true,
            },
        )
    }

    // Limits can always be tightened or removed; only a newly authorized
    // profile needs proof that this account still enrolls it.
    for (const profile of update.helperLaunch?.authorizedProfiles ?? []) {
        if (!authorizesAgentHelperProfile(previous?.helperLaunch, profile))
            changedProfiles.add(
                profileKey(profile.runnerId, profile.profileId),
            )
    }

    if (
        changedProfiles.size
        || participantChecks.size
    ) {
        const customerId = currentCustomerId(userId)

        if (
            !customerId
            || !configuredPorts
        )
            throw new Error('ACCOUNT_RUNNER_ENROLLMENT_UNAVAILABLE')

        if (changedProfiles.size) {
            const available = await configuredPorts.listProfiles(customerId)
            const keys = new Set(
                available.map(profile => profileKey(profile.runnerId, profile.profileId)),
            )

            if ([...changedProfiles].some(key => !keys.has(key)))
                throw new Error('ACCOUNT_RUNNER_PROFILE_UNAVAILABLE')
        }

        for (const {
            scope,
            write,
        } of participantChecks.values()) {
            if (!(await configuredPorts.authorizeParticipant({
                scope,
                userId,
                write,
            })))
                throw new Error('ACCOUNT_PARTICIPANT_UNAVAILABLE')
        }
    }

    if (addedTiers.size) {
        const tiers = await readTiers(userId)

        if ([...addedTiers].some(id => !tiers.some(tier => tier.id === id)))
            throw new Error('ACCOUNT_MODEL_TIER_UNAVAILABLE')
    }
}

export const readConversationLaunchChoices = async (
    scope:AgentOrchestrationSessionScope,
    userId:string,
    includeBusyBuiltInProfiles = false,
    connectedHarness?: AgentHarnessInventoryEntry['harness'],
):Promise<ConversationLaunchChoice[]> => {
    const customerId = currentCustomerId(userId)

    if (
        !customerId
        || !configuredPorts?.listLiveProfiles
    )
        return []

    const profiles = await configuredPorts.listLiveProfiles(customerId)

    if (!profiles.length)
        return []

    const { default: User } = await import('../models/user.ts')
    const preferences = (await User.get(userId))?.preferences?.orchestration

    return profiles.flatMap(({
        runnerId,
        profileId,
        harness,
        location,
        authModes,
        fileResources,
        isolation,
        atCapacity,
        owner,
        codexSettingsSignIn,
    }) => {
        if (
            atCapacity
            && !includeBusyBuiltInProfiles
        )
            return []

        if (
            connectedHarness
            && (runnerId !== configuredPorts?.workspaceAgentRunnerId
                || harness !== connectedHarness
                || location !== 'customer'
                || owner !== 'customer'
                || (harness === 'codex' && !codexSettingsSignIn))
        )
            return []

        const builtIn = harness === 'lixpi' && isolation
        const authMode = builtIn ? 'lixpi-metered' : resolveAccountAgentOrchestration(
            preferences,
            {
                ...scope,
                runnerId,
                profileId,
            },
        ).authMode

        return authMode
            && (!connectedHarness || authMode === 'customer-sign-in')
            && authModes?.includes(authMode)
            ? [{
                runnerId,
                profileId,
                harness,
                location,
                authMode,
                ...(isolation && { isolation }),
                ...(fileResources?.length && { fileResources }),
            }]
            : []
    })
}

export const readConnectedLeadChoices = async (
    scope: AgentOrchestrationSessionScope,
    userId: string,
    harness: AgentHarnessInventoryEntry['harness'],
): Promise<ConversationLaunchChoice[]> => {
    const inventory = await readAccountWorkspaceAgentInventory()

    if (!inventory.some(entry => entry.harness === harness && entry.connection === 'connected'))
        return []

    return await readConversationLaunchChoices(
        scope,
        userId,
        true,
        harness,
    )
}
