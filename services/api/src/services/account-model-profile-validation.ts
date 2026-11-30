import {
    isAgentModelComplexity,
    type AccountModelProfileDraft,
    type AgentCustomHarnessModelMapping,
    type AgentModelClass,
    type AgentModelClassMapping,
    type AgentModelConfigurationProfile,
    type AgentModelRoutingPriority,
    type AgentOrchestrationAuthMode,
    type ConversationParticipantHarness,
} from '@lixpi/constants'

// A profile is stored as one DynamoDB item, which DynamoDB limits to 400 KB
// including attribute names. This bound leaves room for the record fields.
const MAX_PROFILE_BYTES = 262_144
const MAX_LABEL_LENGTH = 100
const MAX_MODEL_IDENTITY_BYTES = 256

const profileIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const runnerIdentityPattern = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/u
const providerPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u
const authModes = new Set<AgentOrchestrationAuthMode>([
    'customer-sign-in',
    'customer-api-key',
    'lixpi-metered',
])

const invalidProfile = (): Error => new Error('ACCOUNT_MODEL_PROFILE_INVALID')

const objectRecord = (value: unknown): Record<string, unknown> => {
    if (
        value === null
        || typeof value !== 'object'
        || Array.isArray(value)
    )
        throw invalidProfile()

    return value as Record<string, unknown>
}

const onlyKeys = (
    record: Record<string, unknown>,
    keys: string[],
): void => {
    if (Object.keys(record).some(key => !keys.includes(key)))
        throw invalidProfile()
}

const matching = (
    value: unknown,
    pattern: RegExp,
): string => {
    if (
        typeof value !== 'string'
        || !pattern.test(value)
    )
        throw invalidProfile()

    return value
}

const modelIdentity = (value: unknown): string => {
    if (
        typeof value !== 'string'
        || !value
        || value !== value.trim()
        || Buffer.byteLength(value) > MAX_MODEL_IDENTITY_BYTES
        || /\p{Cc}/u.test(value)
    )
        throw invalidProfile()

    return value
}

const label = (value: unknown): string => {
    const text = modelIdentity(value)

    if (text.length > MAX_LABEL_LENGTH)
        throw invalidProfile()

    return text
}

const rows = <Row>(
    value: unknown,
    parse: (row: unknown) => Row,
): Row[] => {
    if (!Array.isArray(value))
        throw invalidProfile()

    return value.map(parse)
}

const unique = <Row>(
    entries: Row[],
    key: (entry: Row) => string,
): Row[] => {
    if (new Set(
        entries.map(key),
    ).size !== entries.length)
        throw invalidProfile()

    return entries
}

const harness = (value: unknown): ConversationParticipantHarness => {
    if (
        value === 'lixpi'
        || value === 'claude-code'
        || value === 'codex'
        || value === 'custom'
    )
        return value

    throw invalidProfile()
}

const provider = (value: unknown): string => matching(value, providerPattern)

const runnerIdentity = (value: unknown): string => matching(value, runnerIdentityPattern)

const parseClass = (value: unknown): AgentModelClass => {
    const row = objectRecord(value)
    onlyKeys(row, ['id', 'label', 'minComplexity', 'maxComplexity'])
    const {
        minComplexity,
        maxComplexity,
    } = row

    // Ranges are arbitrary and may overlap, so several classes can be
    // eligible for the same complexity.
    if (
        !isAgentModelComplexity(minComplexity)
        || !isAgentModelComplexity(maxComplexity)
        || minComplexity > maxComplexity
    )
        throw new Error('ACCOUNT_MODEL_PROFILE_COMPLEXITY_INVALID')

    return {
        id: parseAccountModelProfileId(row.id),
        label: label(row.label),
        minComplexity,
        maxComplexity,
    }
}

const parsePriority = (value: unknown): AgentModelRoutingPriority => {
    const row = objectRecord(value)

    if (row.kind === 'model') {
        onlyKeys(row, ['kind', 'modelId'])

        return {
            kind: 'model',
            modelId: modelIdentity(row.modelId),
        }
    }

    if (row.kind === 'provider') {
        onlyKeys(row, ['kind', 'provider'])

        return {
            kind: 'provider',
            provider: provider(row.provider),
        }
    }

    if (row.kind !== 'harness')
        throw invalidProfile()

    onlyKeys(row, ['kind', 'harness', 'authMode'])

    if (
        row.authMode !== undefined
        && !authModes.has(row.authMode as AgentOrchestrationAuthMode)
    )
        throw invalidProfile()

    return {
        kind: 'harness',
        harness: harness(row.harness),
        ...(row.authMode !== undefined ? { authMode: row.authMode as AgentOrchestrationAuthMode } : {}),
    }
}

const priorityKey = (entry: AgentModelRoutingPriority): string => {
    if (entry.kind === 'model')
        return JSON.stringify([entry.kind, entry.modelId])

    if (entry.kind === 'provider')
        return JSON.stringify([entry.kind, entry.provider])

    return JSON.stringify([
        entry.kind,
        entry.harness,
        entry.authMode ?? null,
    ])
}

const parseModelMapping = (
    value: unknown,
    classId: (value: unknown) => string,
): AgentModelClassMapping => {
    const row = objectRecord(value)
    onlyKeys(row, ['modelId', 'modelClassId', 'provider', 'harness'])
    const mappedHarness = row.harness === undefined ? undefined : harness(row.harness)

    // A custom runner gets its model through a custom harness mapping.
    if (mappedHarness === 'custom')
        throw invalidProfile()

    return {
        modelId: modelIdentity(row.modelId),
        modelClassId: classId(row.modelClassId),
        ...(row.provider !== undefined ? { provider: provider(row.provider) } : {}),
        ...(mappedHarness ? { harness: mappedHarness } : {}),
    }
}

const parseCustomHarnessMapping = (
    value: unknown,
    classId: (value: unknown) => string,
    models: AgentModelClassMapping[],
): AgentCustomHarnessModelMapping => {
    const row = objectRecord(value)
    onlyKeys(row, ['runnerId', 'profileId', 'modelId', 'modelClassId'])
    const modelId = modelIdentity(row.modelId)
    const modelClassId = row.modelClassId === undefined ? undefined : classId(row.modelClassId)

    // Without its own class, an enrolled runner inherits the class the owner
    // configured for that model under any harness.
    if (
        !modelClassId
        && !models.some(model => model.modelId === modelId && model.harness === undefined)
    )
        throw invalidProfile()

    return {
        runnerId: runnerIdentity(row.runnerId),
        profileId: runnerIdentity(row.profileId),
        modelId,
        ...(modelClassId ? { modelClassId } : {}),
    }
}

export const parseAccountModelProfileId = (value: unknown): string => matching(value, profileIdPattern)

export const parseAccountModelProfileRevision = (value: unknown): number => {
    if (
        typeof value !== 'number'
        || !Number.isSafeInteger(value)
        || value < 1
        || value === Number.MAX_SAFE_INTEGER
    )
        throw invalidProfile()

    return value
}

// Names are unique per account without regard to case.
export const normalizeAccountModelProfileName = (name: string): string => name.normalize('NFC').toLocaleLowerCase('en-US')

export const parseAccountModelProfileDraft = (value: unknown): AccountModelProfileDraft => {
    const profile = objectRecord(value)
    onlyKeys(profile, ['name', 'classes', 'models', 'customHarnesses', 'priority'])
    const classes = unique(
        rows(profile.classes, parseClass),
        row => row.id,
    )

    if (!classes.length)
        throw invalidProfile()

    const classId = (value: unknown): string => {
        const id = parseAccountModelProfileId(value)

        if (!classes.some(row => row.id === id))
            throw invalidProfile()

        return id
    }
    const models = unique(
        rows(profile.models, row => parseModelMapping(row, classId)),
        row => JSON.stringify([row.harness ?? null, row.modelId]),
    )
    const customHarnesses = unique(
        rows(
            profile.customHarnesses,
            row => parseCustomHarnessMapping(
                row,
                classId,
                models,
            ),
        ),
        row => JSON.stringify([row.runnerId, row.profileId]),
    )
    const mappedModels = new Set([
        ...models.map(model => model.modelId),
        ...customHarnesses.map(mapping => mapping.modelId),
    ])
    const priority = profile.priority === undefined
        ? undefined
        : unique(
            rows(profile.priority, parsePriority),
            priorityKey,
        )

    // Routing takes the first matching rule, so a model rule must name a
    // model this profile maps. Otherwise it could never match.
    if (priority?.some(entry => entry.kind === 'model' && !mappedModels.has(entry.modelId)))
        throw invalidProfile()

    const draft: AccountModelProfileDraft = {
        name: label(profile.name),
        classes,
        models,
        customHarnesses,
        ...(priority ? { priority } : {}),
    }

    if (Buffer.byteLength(
        JSON.stringify(draft),
    ) > MAX_PROFILE_BYTES)
        throw invalidProfile()

    return draft
}

export const parseAccountModelProfile = (value: unknown): AgentModelConfigurationProfile => {
    const {
        id,
        ...draft
    } = objectRecord(value)

    return {
        id: parseAccountModelProfileId(id),
        ...parseAccountModelProfileDraft(draft),
    }
}
