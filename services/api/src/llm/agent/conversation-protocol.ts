import { createHash } from 'node:crypto'
import {
    createConversationSettings,
    isAgentFileGrantSelectionList,
    isAgentModelComplexity,
    isConversationNativeAgentObservationId,
    type ConversationEvent,
    type ConversationRun,
    type ConversationCreateRequest,
    type ConversationGetRequest,
    type ConversationListRequest,
    type ConversationMessageNode,
    type ConversationParticipant,
    type ConversationMessagesRequest,
    type ConversationQueueRequest,
    type ConversationReplayRequest,
    type ConversationSessionCommandKind,
    type ConversationSessionCommandRequest,
    type ConversationSessionReadRequest,
    type ConversationActivityReadRequest,
    type ConversationSettings,
    type ConversationSettingsRequest,
    type ConversationStopRequest,
    type ConversationSubmitRequest,
} from '@lixpi/constants'
import { DOCUMENT_TYPE } from '@lixpi/prosemirror'
import { apiDocumentKinds } from '../../prosemirror/document-kinds.ts'
import { parseAccountModelProfileId } from '../../services/account-model-profile-validation.ts'

export type ConversationRequests = {
    create: ConversationCreateRequest
    list: ConversationListRequest
    get: ConversationGetRequest
    messages: ConversationMessagesRequest
    submit: ConversationSubmitRequest
    settings: ConversationSettingsRequest
    stop: ConversationStopRequest
    queue: ConversationQueueRequest
    replay: ConversationReplayRequest
    session: ConversationSessionCommandRequest
    participants: ConversationSessionReadRequest
    sessionStatus: ConversationSessionReadRequest
    activity: ConversationActivityReadRequest
    reports: ConversationSessionReadRequest
}

const sessionReads = new Set<keyof ConversationRequests>([
    'participants',
    'sessionStatus',
    'activity',
    'reports',
])

// Allowed fields for each session command besides `kind`. A `?` suffix marks
// an optional field.
const sessionCommandFields: Record<ConversationSessionCommandKind, string[]> = {
    'peer-message': ['participantId?', 'messageType', 'text', 'replyTo?', 'nativeQuestion?'],
    'claim-task': ['taskId'],
    'request-tier-review': ['taskId', 'evaluatorId?', 'reason'],
    'resolve-tier-review': ['taskId', 'reviewCommandId', 'tierBand', 'reason'],
    'select-model-configuration': ['profileId?', 'saveAsWorkspaceDefault?', 'onlyBeforeFirstMessage?'],
    promote: ['participantId', 'expectedLeadRevision', 'saveAsWorkspaceDefault?'],
    'make-connected-lead': ['harness', 'expectedLeadRevision'],
    steer: ['participantId', 'taskId?', 'instruction'],
    'request-child': ['parentParticipantId', 'childParticipantId', 'harness', 'displayName', 'runnerId?', 'profileId?', 'taskId?', 'fileGrants?', 'expectedAuthMode?', 'tierBand?'],
    delegate: ['delegatorParticipantId', 'assigneeParticipantId', 'taskId', 'parentTaskId?', 'instruction', 'tierBand?', 'classificationReason?', 'evaluatorId?', 'requiredReportTaskIds?', 'originalQuestion?', 'independent?'],
    interrupt: ['participantId', 'taskId?'],
    complete: ['taskId', 'attemptId', 'ownershipEpoch', 'summary'],
    disconnect: ['participantId'],
    reconnect: ['participantId', 'taskId?', 'attemptId?'],
    terminate: ['participantId?'],
    clear: [],
    retry: ['taskId'],
}

const participantHarnesses = [
    'lixpi',
    'claude-code',
    'codex',
    'custom',
]

const SESSION_TEXT_LIMIT = 16_000
const PARTICIPANT_NAME_LIMIT = 80

const commandFields: Record<keyof ConversationRequests, string[]> = {
    create: ['clientConversationId', 'inheritFromConversationAssetId', 'modelProfileId', 'settings'],
    list: ['cursor', 'limit'],
    get: ['conversationAssetId', 'clientMessageId', 'includeChildTraces', 'childTraceCursor'],
    messages: ['conversationAssetId', 'cursor', 'limit'],
    submit: ['conversationAssetId', 'clientMessageId', 'fragment', 'references', 'settingsRevision', 'midRunPolicy', 'interruptId', 'humanActionResult', 'recipientParticipantId', 'canvasId', 'documentId'],
    settings: ['conversationAssetId', 'expectedRevision', 'patch'],
    stop: ['conversationAssetId', 'runId', 'clientCommandId'],
    queue: ['conversationAssetId', 'expectedRevision', 'clientCommandId', 'action', 'turnIds'],
    replay: ['conversationAssetId', 'afterEventSeq', 'limit'],
    session: ['conversationAssetId', 'commandId', 'sessionGeneration', 'command'],
    participants: ['conversationAssetId', 'cursor', 'limit'],
    sessionStatus: ['conversationAssetId', 'cursor', 'limit'],
    activity: ['conversationAssetId', 'cursor', 'limit', 'view', 'sessionGeneration', 'observationId'],
    reports: ['conversationAssetId', 'cursor', 'limit'],
}

const record = (value: unknown): Record<string, unknown> => {
    if (
        !value
        || typeof value !== 'object'
        || Array.isArray(value)
    )
        throw new Error('INVALID_CONVERSATION_COMMAND')

    return value as Record<string, unknown>
}

const fields = (
    value: Record<string, unknown>,
    allowed: string[],
): void => {
    if (Object.keys(value).some(key => !allowed.includes(key)))
        throw new Error('UNKNOWN_CONVERSATION_FIELD')
}

export const assertConversationId = (value: unknown): string => {
    if (
        typeof value !== 'string'
        || !/^[A-Za-z0-9_-]{1,128}$/u.test(value)
    )
        throw new Error('INVALID_CONVERSATION_ID')

    return value
}

const integer = (
    value: unknown,
    minimum = 0,
    maximum = Number.MAX_SAFE_INTEGER,
): number => {
    if (
        typeof value !== 'number'
        || !Number.isSafeInteger(value)
        || value < minimum
        || value > maximum
    )
        throw new Error('INVALID_CONVERSATION_REVISION')

    return value
}

const choice = (
    value: unknown,
    allowed: string[],
): void => {
    if (
        typeof value !== 'string'
        || !allowed.includes(value)
    )
        throw new Error('INVALID_CONVERSATION_SETTING')
}

const shortText = (value: unknown): void => {
    if (
        typeof value !== 'string'
        || !value.length
        || value.length > 512
    )
        throw new Error('INVALID_CONVERSATION_SETTING')
}

const boundedText = (
    value: unknown,
    limit: number,
): void => {
    if (
        typeof value !== 'string'
        || !value.trim()
        || value.length > limit
    )
        throw new Error('INVALID_CONVERSATION_SESSION_COMMAND')
}

export const validateConversationSettings = (value: unknown): Partial<ConversationSettings> => {
    const settings = record(value)
    fields(settings, ['contextMode', 'midRunPolicy', 'models'])

    if (settings.contextMode !== undefined)
        choice(settings.contextMode, ['explicit', 'discovery', 'mixed'])

    if (settings.midRunPolicy !== undefined)
        choice(settings.midRunPolicy, ['steer', 'stop-first', 'queue'])

    if (settings.models !== undefined) {
        const models = record(settings.models)
        fields(models, ['reasoningModelIds', 'imageModelIds', 'videoModelIds', 'reasoningOptions', 'imageOptions', 'videoOptions'])

        for (const key of ['reasoningModelIds', 'imageModelIds', 'videoModelIds']) {
            const ids = models[key]

            if (
                !Array.isArray(ids)
                || ids.length > 16
                || new Set(ids).size !== ids.length
            )
                throw new Error('INVALID_CONVERSATION_MODELS')

            ids.forEach(shortText)
        }

        for (const [key, allowed] of Object.entries({
            reasoningOptions: ['configGroups'],
            imageOptions: ['configGroups', 'imageSize'],
            videoOptions: ['configGroups', 'aspectRatio', 'resolution', 'duration', 'sourceVideoNodeId', 'sourceForExtension'],
        })) {
            if (models[key] === undefined)
                continue

            const options = record(models[key])
            fields(options, allowed)

            for (const [name, option] of Object.entries(options)) {
                if (name !== 'configGroups') {
                    shortText(option)

                    continue
                }

                if (
                    !Array.isArray(option)
                    || option.length > 32
                )
                    throw new Error('INVALID_CONVERSATION_MODELS')

                for (const groupInput of option) {
                    const group = record(groupInput)
                    fields(group, ['groupId', 'modelIds', 'values'])
                    shortText(group.groupId)

                    if (
                        !Array.isArray(group.modelIds)
                        || group.modelIds.length > 16
                    )
                        throw new Error('INVALID_CONVERSATION_MODELS')

                    group.modelIds.forEach(shortText)
                    const values = record(group.values)

                    if (Object.keys(values).length > 64)
                        throw new Error('INVALID_CONVERSATION_MODELS')

                    Object.values(values).forEach(shortText)
                }
            }
        }
    }

    return structuredClone(settings) as Partial<ConversationSettings>
}

export const resolveConversationSettings = (patch: unknown = {}): ConversationSettings => ({
    ...createConversationSettings(),
    ...validateConversationSettings(patch),
})

export class ConversationProtocol {
    private readonly schema = apiDocumentKinds().schema(DOCUMENT_TYPE.ASSET_CONVERSATION)

    parse<Kind extends keyof ConversationRequests>(
        kind: Kind,
        input: unknown,
    ): ConversationRequests[Kind] {
        const data = record(input)

        if (Buffer.byteLength(
            JSON.stringify(data),
            'utf8',
        ) > 128_000)
            throw new Error('CONVERSATION_COMMAND_TOO_LARGE')

        fields(data, ['protocolVersion', 'workspaceId', ...commandFields[kind]])

        if (data.protocolVersion !== 1)
            throw new Error('UNSUPPORTED_CONVERSATION_PROTOCOL')

        assertConversationId(data.workspaceId)

        if (
            kind !== 'create'
            && kind !== 'list'
        )
            assertConversationId(data.conversationAssetId)

        if (kind === 'create') {
            assertConversationId(data.clientConversationId)

            if (data.inheritFromConversationAssetId !== undefined)
                assertConversationId(data.inheritFromConversationAssetId)

            if (data.modelProfileId !== undefined)
                parseAccountModelProfileId(data.modelProfileId)

            if (data.settings !== undefined)
                validateConversationSettings(data.settings)
        }

        if (
            kind === 'list'
            && data.cursor !== undefined
        )
            assertConversationId(data.cursor)

        if (data.limit !== undefined)
            integer(
                data.limit,
                1,
                100,
            )

        if (
            (kind === 'messages' || sessionReads.has(kind))
            && data.cursor !== undefined
            && (typeof data.cursor !== 'string' || !/^[A-Za-z0-9_-]{1,2048}$/u.test(data.cursor))
        )
            throw new Error('INVALID_CONVERSATION_CURSOR')

        if (kind === 'activity') {
            if (data.view === undefined) {
                if (
                    data.sessionGeneration !== undefined
                    || data.observationId !== undefined
                )
                    throw new Error('INVALID_CONVERSATION_COMMAND')
            } else {
                if (
                    data.view !== 'native-agents'
                    && data.view !== 'native-agent-activity'
                )
                    throw new Error('INVALID_CONVERSATION_COMMAND')

                integer(data.sessionGeneration, 1)

                if (data.view === 'native-agent-activity' ? !isConversationNativeAgentObservationId(data.observationId) : data.observationId !== undefined)
                    throw new Error('INVALID_CONVERSATION_COMMAND')
            }
        }

        if (kind === 'get') {
            if (data.clientMessageId !== undefined)
                assertConversationId(data.clientMessageId)

            if (
                data.includeChildTraces !== undefined
                && typeof data.includeChildTraces !== 'boolean'
            )
                throw new Error('INVALID_CONVERSATION_COMMAND')

            if (data.childTraceCursor !== undefined) {
                if (
                    data.includeChildTraces !== true
                    || typeof data.childTraceCursor !== 'string'
                    || !/^[A-Za-z0-9_-]{1,2048}$/u.test(data.childTraceCursor)
                )
                    throw new Error('INVALID_CONVERSATION_CURSOR')
            }
        }

        if (kind === 'submit') {
            assertConversationId(data.clientMessageId)

            if (
                data.canvasId !== undefined
                && data.documentId !== undefined
            )
                throw new Error('INVALID_CONVERSATION_TARGET')

            if (data.canvasId !== undefined)
                assertConversationId(data.canvasId)

            if (data.documentId !== undefined)
                assertConversationId(data.documentId)

            integer(data.settingsRevision, 1)

            if (data.midRunPolicy !== undefined)
                choice(data.midRunPolicy, ['steer', 'stop-first', 'queue'])

            if (data.interruptId !== undefined)
                assertConversationId(data.interruptId)

            if (data.recipientParticipantId !== undefined)
                assertConversationId(data.recipientParticipantId)

            if (data.humanActionResult !== undefined) {
                const result = record(data.humanActionResult)

                if (
                    !data.interruptId
                    || Object.keys(result).some(key => key !== 'assetId')
                )
                    throw new Error('INVALID_CONVERSATION_HUMAN_ACTION')

                if (result.assetId !== undefined)
                    assertConversationId(result.assetId)
            }

            this.validateFragment(data.fragment)

            if (
                !Array.isArray(data.references)
                || data.references.length > 24
            )
                throw new Error('INVALID_CONVERSATION_REFERENCES')

            const seen = new Set<string>()

            for (const inputReference of data.references) {
                const reference = record(inputReference)
                fields(reference, ['assetId', 'role', 'revision', 'renditionId'])
                assertConversationId(reference.assetId)
                choice(reference.role, ['content', 'conversation', 'provenance', 'media', 'artifact'])

                if (reference.revision !== undefined)
                    integer(reference.revision, 1)

                if (reference.renditionId !== undefined)
                    assertConversationId(reference.renditionId)

                const key = `${reference.assetId}:${reference.role}:${reference.renditionId ?? ''}`

                if (seen.has(key))
                    throw new Error('DUPLICATE_CONVERSATION_REFERENCE')

                seen.add(key)
            }
        }

        if (kind === 'settings') {
            integer(data.expectedRevision, 1)
            validateConversationSettings(data.patch)
        }

        if (kind === 'stop') {
            assertConversationId(data.runId)
            assertConversationId(data.clientCommandId)
        }

        if (kind === 'queue') {
            integer(data.expectedRevision, 1)
            assertConversationId(data.clientCommandId)
            choice(data.action, ['cancel-message', 'resume'])

            if (
                !Array.isArray(data.turnIds)
                || data.turnIds.length > 32
                || new Set(data.turnIds).size !== data.turnIds.length
            )
                throw new Error('INVALID_CONVERSATION_QUEUE')

            data.turnIds.forEach(assertConversationId)

            if (
                data.action === 'cancel-message'
                && data.turnIds.length === 0
            )
                throw new Error('INVALID_CONVERSATION_QUEUE')
        }

        if (kind === 'replay')
            integer(data.afterEventSeq)

        if (kind === 'session') {
            assertConversationId(data.commandId)
            integer(data.sessionGeneration, 1)
            this.validateSessionCommand(data.command)
        }

        return structuredClone(data) as ConversationRequests[Kind]
    }

    private validateSessionCommand(input: unknown): void {
        const command = record(input)

        if (
            typeof command.kind !== 'string'
            || !Object.hasOwn(sessionCommandFields, command.kind)
        )
            throw new Error('INVALID_CONVERSATION_SESSION_COMMAND')

        if (
            command.kind === 'request-child'
            && (command.runnerId === undefined) !== (command.profileId === undefined)
        )
            throw new Error('INVALID_CONVERSATION_SESSION_COMMAND')

        if (
            command.kind === 'delegate'
            && (command.requiredReportTaskIds === undefined) !== (command.originalQuestion === undefined)
        )
            throw new Error('INVALID_CONVERSATION_SESSION_COMMAND')

        const declared = sessionCommandFields[command.kind as ConversationSessionCommandKind]

        if (
            command.kind === 'select-model-configuration'
            && command.profileId !== undefined
            && (typeof command.profileId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(command.profileId))
        )
            throw new Error('INVALID_CONVERSATION_SESSION_COMMAND')

        if (
            command.kind === 'select-model-configuration'
            && command.onlyBeforeFirstMessage !== undefined
            && command.saveAsWorkspaceDefault !== undefined
        )
            throw new Error('INVALID_CONVERSATION_SESSION_COMMAND')

        if (
            command.kind === 'request-child'
            && command.fileGrants !== undefined
            && (!isAgentFileGrantSelectionList(command.fileGrants) || (command.fileGrants.length > 0 && command.runnerId === undefined))
        )
            throw new Error('INVALID_CONVERSATION_SESSION_COMMAND')

        fields(command, ['kind', ...declared.map(field => field.replace(/\?$/u, ''))])

        for (const field of declared) {
            const optional = field.endsWith('?')
            const name = field.replace(/\?$/u, '')
            const value = command[name]

            if (value === undefined) {
                if (optional)
                    continue

                throw new Error('INVALID_CONVERSATION_SESSION_COMMAND')
            }

            if (
                name === 'expectedLeadRevision'
                || name === 'ownershipEpoch'
            )
                integer(value)
            else if (
                name === 'harness'
                && !(command.kind === 'make-connected-lead' ? ['claude-code', 'codex'] : participantHarnesses).includes(value as string)
            )
                throw new Error('INVALID_CONVERSATION_SESSION_COMMAND')
            else if (name === 'tierBand') {
                const band = record(value)
                fields(band, ['minTierId', 'maxTierId', 'complexity'])
                assertConversationId(band.minTierId)
                assertConversationId(band.maxTierId)

                if (
                    band.complexity !== undefined
                    && !isAgentModelComplexity(band.complexity)
                )
                    throw new Error('INVALID_CONVERSATION_SESSION_COMMAND')
            } else if (name === 'independent') {
                if (typeof value !== 'boolean')
                    throw new Error('INVALID_CONVERSATION_SESSION_COMMAND')
            } else if (
                name === 'saveAsWorkspaceDefault'
                || name === 'onlyBeforeFirstMessage'
            ) {
                if (value !== true)
                    throw new Error('INVALID_CONVERSATION_SESSION_COMMAND')
            } else if (name === 'requiredReportTaskIds') {
                if (
                    !Array.isArray(value)
                    || !value.length
                    || new Set(value).size !== value.length
                )
                    throw new Error('INVALID_CONVERSATION_SESSION_COMMAND')

                for (const taskId of value)
                    assertConversationId(taskId)
            } else if (
                name === 'classificationReason'
                || name === 'reason'
            )
                boundedText(value, 1024)
            else if (name === 'expectedAuthMode')
                choice(value, ['customer-sign-in', 'customer-api-key', 'lixpi-metered'])
            else if (name === 'displayName')
                boundedText(value, PARTICIPANT_NAME_LIMIT)
            else if (name === 'messageType')
                choice(value, ['message', 'question', 'answer', 'acknowledgement'])
            else if (name === 'nativeQuestion') {
                if (
                    value !== true
                    || command.messageType !== 'question'
                    || command.participantId !== undefined
                )
                    throw new Error('INVALID_CONVERSATION_SESSION_COMMAND')
            } else if (name === 'text')
                boundedText(value, 4096)
            else if (
                name === 'instruction'
                || name === 'originalQuestion'
                || name === 'summary'
            )
                boundedText(value, SESSION_TEXT_LIMIT)
            else if (
                name !== 'harness'
                && name !== 'fileGrants'
            )
                assertConversationId(value)
        }
    }

    private validateFragment(input: unknown): void {
        const fragment = record(input)

        if (
            fragment.type !== 'aiUserMessage'
            || fragment.attrs !== undefined
        )
            throw new Error('INVALID_CONVERSATION_MESSAGE')

        let hasReference = false
        const walk = (
            node: Record<string, unknown>,
            depth: number,
        ): void => {
            fields(node, ['type', 'text', 'attrs', 'content', 'marks'])

            if (
                depth > 32
                || (depth > 0 && String(node.type).startsWith('ai'))
            )
                throw new Error('INVALID_CONVERSATION_MESSAGE')

            if (node.type === 'prompt_reference')
                hasReference = true

            if (node.content !== undefined) {
                if (
                    !Array.isArray(node.content)
                    || node.content.length > 4096
                )
                    throw new Error('INVALID_CONVERSATION_MESSAGE')

                node.content.forEach(
                    child => walk(
                        record(child),
                        depth + 1,
                    ),
                )
            }
        }
        walk(fragment, 0)
        const node = this.schema.nodeFromJSON(fragment)
        node.check()

        if (
            !node.textContent.trim()
            && !hasReference
        )
            throw new Error('EMPTY_CONVERSATION_MESSAGE')
    }
}

export const conversationRunForViewer = (
    run: ConversationRun,
    userId: string,
): ConversationRun => {
    if (
        !run.humanAction
        || run.humanAction.userId === userId
    )
        return run

    const {
        humanAction: _humanAction,
        interruptId: _interruptId,
        ...visible
    } = run

    return visible
}

export const conversationParticipantForViewer = ({
    nativeWorkerFunding: _funding,
    ...participant
}: ConversationParticipant): ConversationParticipant => participant

export const conversationEventForViewer = (
    event: ConversationEvent,
    userId: string,
): ConversationEvent => {
    if (event.type === 'session.participant.changed')
        return {
            ...event,
            payload: conversationParticipantForViewer(event.payload),
        }

    if (event.type === 'run.state')
        return {
            ...event,
            payload: conversationRunForViewer(event.payload, userId),
        }

    return event
}

export const conversationMessageText = (node: ConversationMessageNode): string => node.text ?? (node.content ?? []).map(conversationMessageText).join(
    node.type === 'aiUserMessage' ? '\n' : '',
)

// Canonicalize object keys while preserving ordered arrays and exact text.
export const conversationPayloadHash = (input: unknown): string => {
    const canonical = (value: unknown): unknown => {
        if (Array.isArray(value))
            return value.map(canonical)

        if (
            value
            && typeof value === 'object'
        )
            return Object.fromEntries(
                Object.keys(value)
                    .sort().map(key => [key, canonical((value as Record<string, unknown>)[key])]),
            )

        return value
    }

    return createHash('sha256')
        .update(
            JSON.stringify(
                canonical(input),
            ),
        )
        .digest('hex')
}
