import { info as debugInfo } from '@lixpi/debug-tools'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { NATS_SUBJECTS, type Workspace } from '@lixpi/constants'
import { connectAgentProofClient, createShelbyLocalProofWorkspace, readShelbyLocalProofIdentity } from './live-agent-session-local-fixture.ts'

describe.runIf(process.env.LIXPI_COMPOSITION_BROWSER_LOCAL === 'true')('Local composition browser acceptance', () => {
    it('persists a typed connection in a disposable authenticated workspace', async () => {
        const {
            request,
            close,
        } = await connectAgentProofClient(await readShelbyLocalProofIdentity())
        const subjects = NATS_SUBJECTS.WORKSPACE_SUBJECTS
        const { workspaceId } = await createShelbyLocalProofWorkspace(request)

        try {
            const read = () => request<Workspace>(subjects.GET_WORKSPACE, { workspaceId })
            const current = await read()
            const catalog = await request<{ data: { items: { entryId: string }[] } }>(
                subjects.COMPOSITIONS.MANAGE,
                {
                    workspaceId,
                    action: 'search',
                    query: 'model inspector',
                },
            )
            expect(catalog.data.items.some(item => item.entryId === 'examples/model-inspector')).toBe(true)

            if (process.env.LIXPI_COMPOSITION_INTERACTIVE === 'true') {
                debugInfo('BROWSER PROOF READY', workspaceId)
                const end = Date.now() + 420000

                while (Date.now() < end) {
                    const state = (await read()).canvasState

                    if (state.edges.some(edge => edge.sourcePortId === 'model' && edge.targetPortId === 'model')) {
                        await delay(60000)
                        expect((await read()).canvasState.edges).toEqual(expect.arrayContaining([expect.objectContaining({
                            sourcePortId: 'model',
                            targetPortId: 'model',
                        })]))

                        return
                    }

                    await delay(3000)
                }

                throw new Error('No typed model connection was saved during the interactive proof.')
            }

            const nodes = ['training-workflow', 'model-inspector', 'interactive-counter'].map((name, index) => ({
                nodeId: randomUUID(),
                type: 'composition',
                position: {
                    x: 80 + (index ? 430 : 0),
                    y: index === 2 ? 480 : 80,
                },
                dimensions: {
                    width: 340,
                    height: 360,
                },
                composition: {
                    pin: {
                        entryId: `examples/${  name}`,
                        revision: 1,
                    },
                    configuration: index === 0 ? {
                        dataset: 'local',
                        target: 'fixture',
                        progress: 64,
                        title: 'Browser proof',
                    } : index === 1 ? { title: 'Model inspector' } : { initial: 19 },
                },
            }))
            const edges = [{
                edgeId: randomUUID(),
                sourceNodeId: nodes[0]!.nodeId,
                targetNodeId: nodes[1]!.nodeId,
                sourcePortId: 'model',
                targetPortId: 'model',
                sourceHandle: 'right',
                targetHandle: 'left',
            }]
            const save = await request(subjects.UPDATE_CANVAS_STATE, {
                workspaceId,
                expectedCanvasStateUpdatedAt: current.canvasStateUpdatedAt ?? current.updatedAt,
                canvasState: {
                    ...current.canvasState,
                    nodes,
                    edges,
                },
            })
            expect(save).toMatchObject({ success: true })
            expect((await read()).canvasState.nodes).toMatchObject(nodes)
            debugInfo('BROWSER PROOF READY', workspaceId)
            await expect(request(subjects.UPDATE_CANVAS_STATE, {
                workspaceId,
                expectedCanvasStateUpdatedAt: (await read()).canvasStateUpdatedAt,
                canvasState: {
                    ...current.canvasState,
                    nodes,
                    edges: [{
                        ...edges[0],
                        targetPortId: 'missing',
                    }],
                },
            })).rejects.toThrow()
            expect((await read()).canvasState.edges).toMatchObject(edges)
        } finally {
            try {
                await request(subjects.DELETE_WORKSPACE, { workspaceId })
            } finally {
                await close()
            }
        }
    }, 520000)
})
