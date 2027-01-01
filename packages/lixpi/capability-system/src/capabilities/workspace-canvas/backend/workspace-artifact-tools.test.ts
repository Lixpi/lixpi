import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type CapabilityActionAuthorizationContext,
} from '../../../backend/capability-action-registry.ts'
import { validateJsonSchemaValue } from '../../../shared/capability-json-schema.ts'
import {
    createWorkspaceArtifactTools,
    scopeCanvasTools,
    type WorkspaceArtifactToolPorts,
} from './workspace-artifact-tools.ts'

const context: CapabilityActionAuthorizationContext = {
    origin: 'model',
    userId: 'user',
    workspaceId: 'workspace',
    conversationAssetId: 'conversation',
    organizationId: 'organization',
    rootCapabilityId: 'workspace-canvas',
    runId: 'run',
    variant: {
        axis: 'request',
        variantKey: 'request',
    },
}

const fixture = (targets: ReturnType<WorkspaceArtifactToolPorts['targets']> = {}) => {
    const ports: WorkspaceArtifactToolPorts = {
        targets: () => targets,
        runOnCanvas: vi.fn<WorkspaceArtifactToolPorts['runOnCanvas']>(async (_scope, _canvasId, work) => await work()),
        catalog: vi.fn<WorkspaceArtifactToolPorts['catalog']>(async () => ({ artifacts: [] })),
        readDocument: vi.fn<WorkspaceArtifactToolPorts['readDocument']>(async () => ({
            doc: {
                type: 'doc',
                content: [{ type: 'paragraph' }],
            },
            version: 1,
        })),
        editDocument: vi.fn<WorkspaceArtifactToolPorts['editDocument']>(async () => ({
            doc: {},
            version: 2,
        })),
    }
    const execute = vi.fn(async () => ({ status: 'completed' }))
    const [canvas] = scopeCanvasTools([{
        kind: 'tool',
        name: 'canvas_graph_tool',
        description: 'Edit the graph.',
        schema: {
            type: 'object',
            properties: { nodeId: { type: 'string' } },
            additionalProperties: false,
        },
        intent: 'execute',
        operationFamilies: ['canvas-interaction'],
        execute,
    }], ports)
    const artifactTool = (name: string) => {
        const entry = createWorkspaceArtifactTools(ports).find(tool => tool.name === name)

        if (
            entry?.kind !== 'tool'
            || !('execute' in entry)
        )
            throw new Error(`Missing tool ${name}`)

        return entry
    }

    if (
        canvas?.kind !== 'tool'
        || !('execute' in canvas)
    )
        throw new Error('Missing graph tool')

    return {
        ports,
        canvas,
        execute,
        artifactTool,
    }
}

describe('workspace artifact targeting', () => {
    it('overrides the submitted canvas per call without changing the default', async () => {
        const {
            ports,
            canvas,
            execute,
        } = fixture({ canvasId: 'submitted' })
        const explicit = {
            canvasId: 'catalog-canvas',
            nodeId: 'node',
        }

        expect(validateJsonSchemaValue(canvas.schema, explicit).valid).toBe(true)
        await canvas.execute(explicit, context)
        await canvas.execute({ nodeId: 'node' }, context)

        expect(ports.runOnCanvas).toHaveBeenNthCalledWith(1, context, 'catalog-canvas', expect.any(Function))
        expect(ports.runOnCanvas).toHaveBeenNthCalledWith(2, context, 'submitted', expect.any(Function))
        expect(execute).toHaveBeenCalledWith({ nodeId: 'node' }, context)
    })

    it('requires a graph target before doing any work', async () => {
        const {
            ports,
            canvas,
            execute,
        } = fixture({ documentId: 'document' })

        expect(await canvas.execute({ nodeId: 'node' }, context)).toMatchObject({
            status: 'error',
            error: { code: 'CANVAS_TARGET_REQUIRED' },
        })
        expect(ports.runOnCanvas).not.toHaveBeenCalled()
        expect(execute).not.toHaveBeenCalled()
    })

    it('uses standalone document targets independently and forwards the expected revision', async () => {
        const {
            ports,
            artifactTool,
        } = fixture({ documentId: 'submitted-document' })

        await artifactTool('read_workspace_document').execute({}, context)
        await artifactTool('edit_workspace_document').execute({
            documentId: 'explicit-document',
            expectedVersion: 1,
            edit: {
                text: 'Edited',
                from: 1,
                to: 1,
            },
        }, context)

        expect(ports.readDocument).toHaveBeenCalledWith(context, 'submitted-document')
        expect(ports.editDocument).toHaveBeenCalledWith(context, 'explicit-document', 1, expect.any(Function))
        expect(ports.runOnCanvas).not.toHaveBeenCalled()
    })

    it('only sends a deletion request and rejects a confirmation argument', async () => {
        const {
            ports,
            artifactTool,
        } = fixture()
        const tool = artifactTool('request_workspace_artifact_deletion')
        const input = {
            kind: 'canvas',
            id: 'catalog-canvas',
        }

        expect(validateJsonSchemaValue(tool.schema, {
            ...input,
            confirmed: true,
        }).valid).toBe(false)
        await tool.execute(input, context)

        expect(ports.catalog).toHaveBeenCalledOnce()
        expect(ports.catalog).toHaveBeenCalledWith(context, {
            ...input,
            action: 'requestDelete',
        })
    })
})
