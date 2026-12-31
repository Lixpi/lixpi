import { randomUUID } from 'node:crypto'
import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    NATS_SUBJECTS,
    type Workspace,
} from '@lixpi/constants'
import {
    connectAgentProofClient,
    createShelbyLocalProofWorkspace,
    readShelbyLocalProofIdentity,
} from './live-agent-session-local-fixture.ts'

describe.runIf(process.env.LIXPI_COMPOSITION_BROWSER_LOCAL === 'true')('Local block discovery', () => {
    it('persists a discovered revision and rejects an invalid connection', async () => {
        const {
            request,
            close,
        } = await connectAgentProofClient(await readShelbyLocalProofIdentity())
        const subjects = NATS_SUBJECTS.WORKSPACE_SUBJECTS
        const { workspaceId } = await createShelbyLocalProofWorkspace(request)

        try {
            const read = () => request<Workspace>(subjects.GET_WORKSPACE, { workspaceId })
            const current = await read()
            const catalog = await request<{ data: { items: {
                entryId: string
                latestRevision: number
            }[] } }>(
                subjects.COMPOSITIONS.MANAGE,
                {
                    workspaceId,
                    action: 'search',
                    query: 'lixpi/service-card',
                },
            )
            const card = catalog.data.items.find(item => item.entryId === 'lixpi/service-card')

            if (!card)
                throw new Error('Service card missing from the workspace catalog')

            const nodes = ['API', 'Worker'].map((title, index) => ({
                nodeId: randomUUID(),
                type: 'composition',
                position: {
                    x: 80 + index * 430,
                    y: 80,
                },
                dimensions: {
                    width: 340,
                    height: 360,
                },
                composition: {
                    pin: {
                        entryId: card.entryId,
                        revision: card.latestRevision,
                    },
                    configuration: { title },
                },
            }))
            const canvasState = {
                ...current.canvasState,
                nodes,
                edges: [],
            }
            const save = await request(subjects.UPDATE_CANVAS_STATE, {
                workspaceId,
                expectedCanvasStateUpdatedAt: current.canvasStateUpdatedAt ?? current.updatedAt,
                canvasState,
            })
            expect(save).toMatchObject({ success: true })
            const saved = await read()
            expect(saved.canvasState.nodes).toMatchObject(nodes)
            await expect(request(subjects.UPDATE_CANVAS_STATE, {
                workspaceId,
                expectedCanvasStateUpdatedAt: saved.canvasStateUpdatedAt,
                canvasState: {
                    ...canvasState,
                    edges: [{
                        edgeId: randomUUID(),
                        sourceNodeId: nodes[0]!.nodeId,
                        targetNodeId: nodes[1]!.nodeId,
                        sourcePortId: 'missing-output',
                        targetPortId: 'missing-input',
                        sourceHandle: 'right',
                        targetHandle: 'left',
                    }],
                },
            })).rejects.toThrow()
            expect((await read()).canvasState.edges).toEqual([])
        } finally {
            try {
                await request(subjects.DELETE_WORKSPACE, { workspaceId })
            } finally {
                await close()
            }
        }
    }, 30_000)
})
