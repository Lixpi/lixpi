import { isThemePreference } from '@lixpi/themes'
import {
    type AccountAgentPreferences,
    type AccountPreferencesUpdate,
    type AgentHelperLaunchGrant,
    type AgentHelperLaunchPolicy,
    type AgentHelperLaunchProfile,
    type AgentOrchestrationDefaults,
    type AgentOrchestrationOverride,
    type AgentOrchestrationRecovery,
    type AgentOrchestrationSessionScope,
    type ConversationParticipantHarness,
} from '@lixpi/constants'

const invalidPreferences = (): Error => new Error('INVALID_ACCOUNT_PREFERENCES')

const preferenceRecord = (value: unknown): Record<string, unknown> => {
    if (
        value === null
        || typeof value !== 'object'
        || Array.isArray(value)
    )
        throw invalidPreferences()

    return value as Record<string, unknown>
}

const onlyKeys = (
    record: Record<string, unknown>,
    keys: string[],
): void => {
    if (Object.keys(record).some(key => !keys.includes(key)))
        throw invalidPreferences()
}

const identifier = (value: unknown): string => {
    if (
        typeof value !== 'string'
        || !/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/.test(value)
    )
        throw invalidPreferences()

    return value
}

const wholeNumber = (
    value: unknown,
    minimum: number,
): number => {
    if (
        typeof value !== 'number'
        || !Number.isSafeInteger(value)
        || value < minimum
    )
        throw invalidPreferences()

    return value
}

const preferenceList = <Entry>(
    value: unknown,
    parse: (entry: unknown) => Entry,
): Entry[] => {
    if (
        !Array.isArray(value)
        || value.length > 100
    )
        throw invalidPreferences()

    return value.map(parse)
}

const uniqueEntries = <Entry>(
    entries: Entry[],
    key: (entry: Entry) => string,
): Entry[] => {
    if (new Set(
        entries.map(key),
    ).size !== entries.length)
        throw invalidPreferences()

    return entries
}

const parseAgentPreferences = (value: unknown): AccountAgentPreferences => {
    const agent = preferenceRecord(value)
    const {
        contextMode,
        midRunPolicy,
    } = agent

    if (
        Object.keys(agent).length !== 2
        || (contextMode !== 'explicit' && contextMode !== 'discovery' && contextMode !== 'mixed')
        || (midRunPolicy !== 'steer' && midRunPolicy !== 'stop-first' && midRunPolicy !== 'queue')
    )
        throw invalidPreferences()

    return {
        contextMode,
        midRunPolicy,
    }
}

const parseHarness = (value: unknown): ConversationParticipantHarness => {
    if (
        value === 'lixpi'
        || value === 'claude-code'
        || value === 'codex'
        || value === 'custom'
    )
        return value

    throw invalidPreferences()
}

const parseRecovery = (value: unknown): AgentOrchestrationRecovery => {
    const record = preferenceRecord(value)
    const graceMs = wholeNumber(record.graceMs, 0)

    if (record.onLeadLoss === 'pause') {
        onlyKeys(record, ['graceMs', 'onLeadLoss'])

        return {
            graceMs,
            onLeadLoss: 'pause',
        }
    }

    if (record.onLeadLoss !== 'takeover')
        throw invalidPreferences()

    onlyKeys(record, ['graceMs', 'onLeadLoss', 'eligibleHarnesses', 'eligibleTierIds'])

    const recovery: AgentOrchestrationRecovery = {
        graceMs,
        onLeadLoss: 'takeover',
    }

    if (record.eligibleHarnesses !== undefined) {
        recovery.eligibleHarnesses = uniqueEntries(
            preferenceList(record.eligibleHarnesses, parseHarness),
            entry => entry,
        )

        if (!recovery.eligibleHarnesses.length)
            throw invalidPreferences()
    }

    if (record.eligibleTierIds !== undefined) {
        recovery.eligibleTierIds = uniqueEntries(
            preferenceList(record.eligibleTierIds, identifier),
            entry => entry,
        )

        if (!recovery.eligibleTierIds.length)
            throw invalidPreferences()
    }

    return recovery
}

const parseOrchestrationDefaults = (value: unknown): AgentOrchestrationDefaults => {
    const record = preferenceRecord(value)
    onlyKeys(record, ['placement', 'authMode', 'recovery', 'attemptHeartbeat', 'clarificationRecipient'])
    const defaults: AgentOrchestrationDefaults = {}

    if (record.clarificationRecipient !== undefined) {
        if (
            record.clarificationRecipient !== 'assigner'
            && record.clarificationRecipient !== 'lead'
        )
            throw invalidPreferences()

        defaults.clarificationRecipient = record.clarificationRecipient
    }

    if (record.placement !== undefined) {
        if (
            record.placement !== 'customer'
            && record.placement !== 'lixpi-hosted'
        )
            throw invalidPreferences()

        defaults.placement = record.placement
    }

    if (record.authMode !== undefined) {
        if (
            record.authMode !== 'customer-sign-in'
            && record.authMode !== 'customer-api-key'
            && record.authMode !== 'lixpi-metered'
        )
            throw invalidPreferences()

        defaults.authMode = record.authMode
    }

    if (record.recovery !== undefined)
        defaults.recovery = parseRecovery(record.recovery)

    if (record.attemptHeartbeat !== undefined) {
        const heartbeat = preferenceRecord(record.attemptHeartbeat)
        onlyKeys(heartbeat, ['intervalMs', 'missedThreshold'])
        const intervalMs = wholeNumber(heartbeat.intervalMs, 1)
        const missedThreshold = wholeNumber(heartbeat.missedThreshold, 1)

        if (intervalMs * missedThreshold > 2_147_483_647)
            throw invalidPreferences()

        defaults.attemptHeartbeat = {
            intervalMs,
            missedThreshold,
        }
    }

    return defaults
}

const sessionScopeKeys = [
    'organizationId',
    'workspaceId',
    'conversationAssetId',
    'sessionGeneration',
]
const parseSessionScope = (scope: Record<string, unknown>): AgentOrchestrationSessionScope => ({
    organizationId: identifier(scope.organizationId),
    workspaceId: identifier(scope.workspaceId),
    conversationAssetId: identifier(scope.conversationAssetId),
    sessionGeneration: wholeNumber(scope.sessionGeneration, 1),
})

const parseOverride = (value: unknown): AgentOrchestrationOverride => {
    const record = preferenceRecord(value)
    onlyKeys(record, ['scope', 'preferences'])
    const scope = preferenceRecord(record.scope)
    const preferences = parseOrchestrationDefaults(record.preferences)

    if (!Object.keys(preferences).length)
        throw invalidPreferences()

    if (scope.kind === 'profile') {
        onlyKeys(scope, ['kind', 'runnerId', 'profileId'])

        return {
            scope: {
                kind: 'profile',
                runnerId: identifier(scope.runnerId),
                profileId: identifier(scope.profileId),
            },
            preferences,
        }
    }

    if (scope.kind !== 'participant')
        throw invalidPreferences()

    onlyKeys(scope, [...sessionScopeKeys, 'kind', 'participantId'])

    return {
        scope: {
            kind: 'participant',
            ...parseSessionScope(scope),
            participantId: identifier(scope.participantId),
        },
        preferences,
    }
}

const parseGrant = (value: unknown): AgentHelperLaunchGrant => {
    const record = preferenceRecord(value)
    onlyKeys(record, [...sessionScopeKeys, 'grantId', 'purpose', 'parentParticipantId', 'runnerId', 'profileId', 'maxLaunches'])

    if (
        record.purpose !== 'delegate'
        && record.purpose !== 'takeover'
    )
        throw invalidPreferences()

    return {
        ...parseSessionScope(record),
        grantId: identifier(record.grantId),
        purpose: record.purpose,
        parentParticipantId: identifier(record.parentParticipantId),
        runnerId: identifier(record.runnerId),
        profileId: identifier(record.profileId),
        maxLaunches: wholeNumber(record.maxLaunches, 1),
    }
}

const parseHelperProfile = (value: unknown): AgentHelperLaunchProfile => {
    const record = preferenceRecord(value)
    onlyKeys(record, ['runnerId', 'profileId'])

    return {
        runnerId: identifier(record.runnerId),
        profileId: identifier(record.profileId),
    }
}

const parseHelperLaunch = (value: unknown): AgentHelperLaunchPolicy => {
    const record = preferenceRecord(value)
    onlyKeys(record, ['authorizedProfiles', 'maxLaunches', 'maxDepth'])

    return {
        authorizedProfiles: uniqueEntries(
            preferenceList(record.authorizedProfiles, parseHelperProfile),
            entry => JSON.stringify([entry.runnerId, entry.profileId]),
        ),
        ...(record.maxLaunches !== undefined && { maxLaunches: wholeNumber(record.maxLaunches, 1) }),
        ...(record.maxDepth !== undefined && { maxDepth: wholeNumber(record.maxDepth, 1) }),
    }
}

// Model profiles are separate account records with their own subjects, so an
// orchestration write cannot carry them.
const parseOrchestration = (value: unknown): NonNullable<AccountPreferencesUpdate['orchestration']> => {
    const record = preferenceRecord(value)
    onlyKeys(record, ['baseRevision', 'defaults', 'overrides', 'launchGrants', 'helperLaunch'])
    const baseRevision = wholeNumber(record.baseRevision, 0)

    if (baseRevision === Number.MAX_SAFE_INTEGER)
        throw invalidPreferences()

    const overrides = uniqueEntries(
        preferenceList(record.overrides, parseOverride),
        entry => JSON.stringify(entry.scope),
    )
    const launchGrants = uniqueEntries(
        preferenceList(record.launchGrants, parseGrant),
        entry => entry.grantId,
    )
    const updated = {
        baseRevision,
        defaults: parseOrchestrationDefaults(record.defaults),
        overrides,
        launchGrants: uniqueEntries(
            launchGrants,
            grant => JSON.stringify([
                grant.organizationId,
                grant.workspaceId,
                grant.conversationAssetId,
                grant.sessionGeneration,
                grant.parentParticipantId,
                grant.runnerId,
                grant.profileId,
                grant.purpose,
            ]),
        ),
        ...(record.helperLaunch !== undefined && { helperLaunch: parseHelperLaunch(record.helperLaunch) }),
    }

    if (Buffer.byteLength(
        JSON.stringify(updated),
    ) > 65536)
        throw invalidPreferences()

    return updated
}

export const parseAccountPreferences = (value: unknown): AccountPreferencesUpdate => {
    const entries = Object.entries(
        preferenceRecord(value),
    )

    if (!entries.length)
        throw invalidPreferences()

    const preferences: AccountPreferencesUpdate = {}

    for (const [key, preference] of entries) {
        if (
            key === 'appearance'
            && isThemePreference(preference)
        )
            preferences.appearance = preference
        else if (key === 'agent')
            preferences.agent = parseAgentPreferences(preference)
        else if (key === 'orchestration')
            preferences.orchestration = parseOrchestration(preference)
        else
            throw invalidPreferences()
    }

    return preferences
}
