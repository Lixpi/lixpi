import {
    type WorkspaceArtifactRequest,
    type WorkspaceArtifactResult,
} from '@lixpi/constants'
import {
    type HeadlessProseMirrorEngine,
} from '@lixpi/prosemirror/backend/headless-engine'
import {
    type CapabilityActionAuthorizationContext,
} from '../../../backend/capability-action-registry.ts'
import {
    type CapabilityAgentRegistration,
} from '../../../backend/capability-agent-registry.ts'
import {
    documentEditSchema,
    documentPassageSchema,
    WORKSPACE_CANVAS_OPERATION,
} from './canvas-agent-tools.ts'
import {
    prepareCanvasDocumentStep,
    readDocumentPassage,
    validateDocumentChartSources,
    type DocumentPassage,
} from './canvas-agent-documents.ts'
import {
    type CanvasAgentDocument,
    type CanvasAgentDocumentEdit,
    type CanvasAgentPreparedStep,
} from './canvas-agent-ports.ts'

type Context = CapabilityActionAuthorizationContext
type ArtifactRequest = Pick<WorkspaceArtifactRequest, 'kind' | 'id' | 'title'> & {
    action: 'list' | 'create' | 'rename' | 'requestDelete'
}

export type WorkspaceArtifactToolPorts = {
    targets: (context: Context) => {
        canvasId?: string
        documentId?: string
    }
    runOnCanvas: (
        context: Context,
        canvasId: string,
        work: () => Promise<unknown>,
    ) => Promise<unknown>
    catalog: (
        context: Context,
        request: ArtifactRequest,
    ) => Promise<WorkspaceArtifactResult>
    readDocument: (
        context: Context,
        documentId: string,
    ) => Promise<CanvasAgentDocument>
    editDocument: (
        context: Context,
        documentId: string,
        expectedVersion: number,
        prepare: (engine: HeadlessProseMirrorEngine) => CanvasAgentPreparedStep | undefined,
    ) => Promise<CanvasAgentDocument>
}

const identifier = {
    type: 'string',
    pattern: '^[A-Za-z0-9_.:-]{1,192}$',
}
const kind = {
    type: 'string',
    enum: ['canvas', 'document'],
}
const title = {
    type: 'string',
    minLength: 1,
    maxLength: 280,
}
const schema = (
    properties: Record<string, unknown>,
    required: string[] = [],
): Record<string, unknown> => ({
    type: 'object',
    properties,
    required,
    additionalProperties: false,
})

const targetRequired = (
    code: string,
    message: string,
) => ({
    status: 'error',
    error: {
        code,
        message,
        recoverable: true,
    },
})

const artifactErrors: Readonly<Record<string, string>> = {
    WORKSPACE_CANVAS_NOT_FOUND: 'List available workspace canvases and use a current canvas ID.',
    WORKSPACE_DOCUMENT_NOT_FOUND: 'List available standalone documents and use a current document ID.',
    ARTIFACT_NOT_FOUND: 'List workspace artifacts and use a current ID and matching kind.',
    ARTIFACT_DELETING: 'The artifact is being deleted. Use the workspace catalog to choose a current target.',
    INVALID_ARTIFACT_ID: 'Use the artifact ID returned by the workspace catalog.',
    INVALID_ARTIFACT_TITLE: 'Supply a title between 1 and 280 characters.',
    CANVAS_DOCUMENT_VERSION_CONFLICT: 'Read the current document and recalculate the edit against that revision.',
    CANVAS_DOCUMENT_STEP_INVALID: 'Read the document and use a supported ProseMirror step at the current range.',
    CANVAS_CHART_SOURCE_NOT_FOUND: 'Supply the chart data directly in the standalone document.',
    CANVAS_ASSET_WRITE_BUSY: 'An edit is being published. Read the current document before retrying.',
}

const withArtifactErrors = async (work: () => Promise<unknown>): Promise<unknown> => {
    try {
        return await work()
    } catch (error) {
        if (
            error instanceof Error
            && Object.hasOwn(artifactErrors, error.message)
        )
            return targetRequired(error.message, artifactErrors[error.message]!)

        throw error
    }
}

export const scopeCanvasTools = (
    entries: CapabilityAgentRegistration[],
    ports: WorkspaceArtifactToolPorts,
): CapabilityAgentRegistration[] =>
    entries.map(entry => {
        if (
            entry.kind !== 'tool'
            || !('execute' in entry)
        )
            return entry

        return {
            ...entry,
            description: `${entry.description} Pass canvasId for an explicitly targeted canvas. If omitted, this uses the canvas selected when the message was sent.`,
            schema: {
                ...entry.schema,
                properties: {
                    ...entry.schema.properties as Record<string, unknown>,
                    canvasId: identifier,
                },
            },
            execute: async (input, context) => {
                const {
                    canvasId: explicitCanvasId,
                    ...args
                } = input
                const canvasId = typeof explicitCanvasId === 'string' ? explicitCanvasId : ports.targets(context).canvasId

                if (!canvasId)
                    return targetRequired(
                        'CANVAS_TARGET_REQUIRED',
                        'Use list_workspace_artifacts to identify a canvas, then pass its canvasId. If the request calls for a new canvas, create one first.',
                    )

                return await withArtifactErrors(
                    async () => await ports.runOnCanvas(
                        context,
                        canvasId,
                        async () => await entry.execute(args, context),
                    ),
                )
            },
        }
    })

type CatalogTool = {
    name: string
    description: string
    action: ArtifactRequest['action']
    schema: Record<string, unknown>
}

const catalogTools: CatalogTool[] = [
    {
        name: 'list_workspace_artifacts',
        description: 'List the named canvases and standalone documents in this workspace, with their IDs. Optionally filter by kind. Use this to resolve the artifact a person named.',
        action: 'list',
        schema: schema({ kind }),
    },
    {
        name: 'create_workspace_artifact',
        description: 'Create a blank named canvas or standalone document when requested. Use the returned ID to edit its content. The conversation shows an openable card.',
        action: 'create',
        schema: schema(
            {
                kind,
                title,
            },
            ['kind', 'title'],
        ),
    },
    {
        name: 'rename_workspace_artifact',
        description: 'Rename an existing canvas or standalone document by its catalog ID.',
        action: 'rename',
        schema: schema(
            {
                kind,
                id: identifier,
                title,
            },
            ['kind', 'id', 'title'],
        ),
    },
    {
        name: 'request_workspace_artifact_deletion',
        description: 'Ask the person to confirm deletion of a canvas or standalone document. The person reviews and confirms this in the workspace controls.',
        action: 'requestDelete',
        schema: schema(
            {
                kind,
                id: identifier,
            },
            ['kind', 'id'],
        ),
    },
]

const createCatalogTools = (ports: WorkspaceArtifactToolPorts): CapabilityAgentRegistration[] =>
    catalogTools.map(
        tool => ({
            kind: 'tool',
            name: tool.name,
            description: tool.description,
            schema: tool.schema,
            intent: tool.action === 'list' ? 'inspect' : 'execute',
            operationFamilies: tool.action === 'list' ? [] : [WORKSPACE_CANVAS_OPERATION],
            externalSession: true,
            execute: async (input, context) => await withArtifactErrors(
                async () => ({
                    status: 'completed',
                    data: await ports.catalog(
                        context,
                        {
                            ...input,
                            action: tool.action,
                        },
                    ),
                }),
            ),
        }),
    )

export const createWorkspaceArtifactTools = (ports: WorkspaceArtifactToolPorts): CapabilityAgentRegistration[] => [
    ...createCatalogTools(ports),
    {
        kind: 'tool',
        name: 'read_workspace_document',
        description: 'Read a standalone workspace document by ID. If you omit documentId, this uses the document selected when the message was sent. Pass passage to read a range of top-level blocks.',
        schema: schema({
            documentId: identifier,
            passage: documentPassageSchema,
        }),
        intent: 'inspect',
        operationFamilies: [],
        externalSession: true,
        execute: async (input, context) => await withArtifactErrors(async () => {
            const documentId = input.documentId as string | undefined ?? ports.targets(context).documentId

            if (!documentId)
                return targetRequired('WORKSPACE_DOCUMENT_TARGET_REQUIRED', 'List workspace documents and supply a documentId.')

            const document = await ports.readDocument(context, documentId)

            return {
                status: 'completed',
                data: {
                    documentId,
                    ...readDocumentPassage(document, input.passage as DocumentPassage | undefined),
                },
            }
        }),
    },
    {
        kind: 'tool',
        name: 'edit_workspace_document',
        description: 'Edit a standalone workspace document. Read it first and send its expectedVersion with a single ProseMirror step, text range replacement, chart with its own data, or complete JSON replacement of the top-level blocks. If omitted, documentId defaults to the selection at message submission.',
        schema: schema(
            {
                documentId: identifier,
                expectedVersion: {
                    type: 'integer',
                    minimum: 0,
                    maximum: Number.MAX_SAFE_INTEGER,
                },
                edit: documentEditSchema,
            },
            ['expectedVersion', 'edit'],
        ),
        intent: 'execute',
        operationFamilies: [WORKSPACE_CANVAS_OPERATION],
        externalSession: true,
        execute: async (input, context) => await withArtifactErrors(async () => {
            const documentId = input.documentId as string | undefined ?? ports.targets(context).documentId

            if (!documentId)
                return targetRequired('WORKSPACE_DOCUMENT_TARGET_REQUIRED', 'List workspace documents and supply a documentId.')

            const document = await ports.editDocument(
                context,
                documentId,
                input.expectedVersion as number,
                engine => {
                    const prepared = prepareCanvasDocumentStep(engine, input.edit as CanvasAgentDocumentEdit)

                    if (prepared)
                        validateDocumentChartSources(prepared, [])

                    return prepared
                },
            )

            return {
                status: 'completed',
                data: {
                    documentId,
                    version: document.version,
                },
            }
        }),
    },
]
