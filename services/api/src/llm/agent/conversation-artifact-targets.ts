import {
    type ConversationArtifactTargets,
} from '@lixpi/constants'

export const conversationArtifactTargets = (turn: ConversationArtifactTargets | undefined): ConversationArtifactTargets => ({
    ...(turn?.canvasId ? { canvasId: turn.canvasId } : {}),
    ...(turn?.documentId ? { documentId: turn.documentId } : {}),
})

export const conversationArtifactInstructions = (turn: ConversationArtifactTargets | undefined): string =>
    [
        'Write what you produce directly in your reply, because that is where the user expects it. Deliver generated media and charts in chat by default. Changing the shared workspace is a separate action that every participant sees. Use workspace changes when the human request calls for a canvas or document result, or asks to work on existing workspace content. Earlier workspace actions in this conversation served earlier requests and do not set a default for new ones.',
        'Resolve explicitly named canvases and standalone documents with list_workspace_artifacts. Use the returned ID for that operation. A supplied ID takes priority over the selection captured at message submission.',
        'Create a named artifact when the request calls for a new canvas or standalone document. Ask the person if multiple targets match. An empty selection alone does not call for creation.',
        'Use the standalone document tools for documents in the artifact catalog. Use the canvas document tools with a canvas and node ID for documents contained in a canvas.',
        turn?.canvasId ? `Canvas selected at submission: ${turn.canvasId}.` : 'No canvas was selected at submission.',
        turn?.documentId ? `Standalone document selected at submission: ${turn.documentId}.` : 'No standalone document was selected at submission.',
    ].join('\n')
