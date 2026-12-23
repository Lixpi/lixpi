export * from './canvas-chart.ts'
export * from './chart.ts'
export * from './chart-example-details/registry.ts'
export { type ChartExampleDetail } from './chart-example-details/detail.ts'
export * from './types.ts'
export * from './asset-types.ts'
export * from './aws-resources.ts'
export * from './account-admission.ts'
export * from './account-preferences.ts'
export * from './agent-conversation.ts'
export * from './agent-session.ts'
export * from './agent-model-configuration.ts'
export * from './account-model-profiles.ts'
export * from './agent-private-sandbox.ts'
export * from './codex-account.ts'
export * from './media-generation-progress.ts'
export * from './canvas-shape.ts'
export {
    mediaGenerationLayoutSettings,
    workspaceCollisionSettings,
    type MediaGenerationLayoutSettings,
    type WorkspaceCollisionFlowSettings,
    type WorkspaceCollisionNodeTypeSettings,
    type WorkspaceCollisionSettings,
} from './media-generation-layout-settings.ts'
export {
    workspacePersistenceSettings,
    type WorkspacePersistenceSettings,
} from './workspace-persistence-settings.ts'

import natsSubjects from '../nats-subjects.json' with { type: 'json' }
import aiInteractionConstants from '../ai-interaction-constants.json' with { type: 'json' }

// Single dynamic export of all NATS subjects
export const NATS_SUBJECTS = natsSubjects

type SubjectTree = { [name: string]: string | SubjectTree }
type SubjectPaths<Tree, Prefix extends string = ''> = {
    readonly [Name in keyof Tree & string]: Tree[Name] extends string
        ? `${Prefix}${Name}`
        : SubjectPaths<Tree[Name], `${Prefix}${Name}.`>
}

const buildSubjectPaths = (
    tree: SubjectTree,
    prefix = '',
): SubjectTree => Object.fromEntries(
    Object.entries(tree).map(
        ([name, subject]) => [
            name,
            typeof subject === 'string' ? `${prefix}${name}` : buildSubjectPaths(subject, `${prefix}${name}.`),
        ],
    ),
)
const subjectPaths = buildSubjectPaths(NATS_SUBJECTS) as SubjectPaths<typeof NATS_SUBJECTS>

export const getNatsSubjectPath = <Path extends string>(select: (subjects: typeof subjectPaths) => Path): Path => select(subjectPaths)

export const getNatsUserSubjectToken = (userId: string): string => [...new TextEncoder().encode(userId)]
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('')

export const getCanvasCollaborationEventSubject = (userId: string): string =>
    `${NATS_SUBJECTS.WORKSPACE_SUBJECTS.CANVAS_EVENTS}.${getNatsUserSubjectToken(userId)}`

export const getNatsUserInboxPrefix = (userId: string): string => {
    if (!userId)
        throw new Error('A user identity is required for a NATS reply inbox')

    return `_INBOX.${getNatsUserSubjectToken(userId)}`
}

export const getAiInteractionResponseSubject = (
    userId: string,
    scopeId: string,
    conversationOrRunId: string,
): string =>
    [
        NATS_SUBJECTS.AI_INTERACTION_SUBJECTS.CHAT_SEND_MESSAGE_RESPONSE,
        getNatsUserSubjectToken(userId),
        scopeId.replace(/[^A-Za-z0-9_-]/g, '_'),
        conversationOrRunId.replace(/[^A-Za-z0-9_-]/g, '_'),
    ].join('.')

export const getAiInteractionCanonicalResponseSubject = (
    scopeId: string,
    conversationOrRunId: string,
): string => [
    NATS_SUBJECTS.AI_INTERACTION_SUBJECTS.CHAT_SEND_MESSAGE_RESPONSE,
    scopeId.replace(/[^A-Za-z0-9_-]/g, '_'),
    conversationOrRunId.replace(/[^A-Za-z0-9_-]/g, '_'),
].join('.')

export const getAssetEventSubject = (
    userId: string,
    canonicalSubject: string,
): string => `${canonicalSubject}.${getNatsUserSubjectToken(userId)}`

export const getCapabilityUserEventSubject = (
    userId: string,
    canonicalSubject: string,
): string => `${canonicalSubject}.${getNatsUserSubjectToken(userId)}`

export const getMediaGenerationUserEventSubject = (
    userId: string,
    canonicalSubject: string,
): string => `${canonicalSubject}.${getNatsUserSubjectToken(userId)}`

// AI interaction constants
export const AI_INTERACTION_CONSTANTS = aiInteractionConstants
export const STREAM_STATUS = AI_INTERACTION_CONSTANTS.STREAM_STATUS as {
    readonly [K in keyof typeof AI_INTERACTION_CONSTANTS.STREAM_STATUS]: K
}
export type StreamStatus = typeof STREAM_STATUS[keyof typeof STREAM_STATUS]

// Schema version stamped onto every ContentDescriptor (see ContentDescriptor in
// types.ts). Bump when the descriptor shape or generation prompt changes so
// stale descriptors can be detected/regenerated. SUMMARY_MAX_LENGTH keeps the
// summary "descriptive but not massive" — short enough to feed into model
// context (e.g. the branch-resolver transcript) without bloat.
export const MEDIA_DESCRIPTOR_VERSION = 'media-descriptor-v2'
export const MEDIA_DESCRIPTOR_SUMMARY_MAX_LENGTH = 280
export const MEDIA_DESCRIPTOR_TITLE_MAX_WORDS = 3

// Upper bound on the plain-text fed into a document/conversation Asset descriptor pass. A
// descriptor only needs the gist, so we cap the prompt rather than paying to
// summarize an entire long document/transcript every edit.
export const CONTENT_DESCRIPTOR_TEXT_INPUT_MAX_LENGTH = 12000

export enum LoadingStatus {
    idle = 'idle',
    loading = 'loading',
    success = 'success',
    error = 'error',
}

export enum AuthenticationStatus {
    success = 'Success',
    userNotFound = 'User Not Found',
}

export {
    isAgentLocalModelDescriptor,
    localAgentModelId,
    type AgentLocalModelDescriptor,
} from './agent-local-model.ts'

export * from './workspace-agent-configuration.ts'
