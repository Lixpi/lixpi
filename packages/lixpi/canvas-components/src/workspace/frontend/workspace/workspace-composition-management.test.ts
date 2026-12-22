// @vitest-environment happy-dom
import {
    expect,
    it,
    vi,
} from 'vitest'
import {
    WorkspaceCompositionManagement,
    type CompositionManagementRequest,
} from './workspace-composition-management.ts'
import  { type CompositionManifest } from '@lixpi/svg-shapes-library/compositions'

it('places a pinned bundled entry and only offers compatible unoccupied source ports', async () => {
    const consumer: CompositionManifest = {
        schemaVersion: 1,
        pin: {
            entryId: 'test/inspect',
            revision: 3,
        },
        name: 'Inspector',
        description: 'Inspect a model',
        requires: {
            primitives: ['text'],
            capabilities: [],
        },
        configuration: { title: {
            type: 'string',
            required: true,
        } },
        ports: [{
            id: 'model',
            direction: 'input',
            dataType: 'model',
        }],
        requiredInputs: ['model'],
        dependencies: [],
        examples: [{
            id: 'first',
            name: 'Example',
            configuration: {title: 'Test'},
        }],
        layout: {
            type: 'text',
            role: 'title',
            value: 'Test',
        },
    }
    const producer: CompositionManifest = {
        ...consumer,
        pin: {
            entryId: 'test/train',
            revision: 2,
        },
        name: 'Train',
        requiredInputs: [],
        ports: [
            {
                id: 'data',
                direction: 'output',
                dataType: 'dataset',
            },
            {
                id: 'occupied',
                direction: 'output',
                dataType: 'model',
            },
            {
                id: 'trained',
                direction: 'output',
                dataType: 'model',
            },
        ],
    }
    const place = vi.fn(async () => {})
    const management = new WorkspaceCompositionManagement(document, async () => ({
        items: [{
            bundled: true,
            entryId: consumer.pin.entryId,
            latestRevision: 3,
            summary: {
                name: consumer.name,
                description: consumer.description,
            },
        }],
    }), {
        resolve: async pin => pin.entryId === producer.pin.entryId ? producer : consumer,
        read: () => ({
            viewport: {
                x: 0,
                y: 0,
                zoom: 1,
            },
            nodes: [{
                type: 'composition',
                nodeId: 'source',
                composition: {
                    pin: producer.pin,
                    configuration: {},
                },
                position: {
                    x: 0,
                    y: 0,
                },
                dimensions: {
                    width: 300,
                    height: 200,
                },
            }],
            edges: [{
                edgeId: 'existing',
                sourceNodeId: 'source',
                targetNodeId: 'other',
                sourcePortId: 'occupied',
            }],
        }),
        place,
    })
    document.body.append(management.element)
    const button = (label: string) => [...management.element.querySelectorAll('button')].find(candidate => candidate.textContent?.includes(label))!

    try {
        button('Compositions').click()
        await vi.waitFor(() => expect(button('Inspector')).toBeDefined())
        button('Inspector').click()
        await vi.waitFor(() => expect(button('Add to canvas')).toBeDefined())
        expect(button('Preview deletion impact')).toBeUndefined()
        const input = management.element.querySelector('select')!
        expect(input.options).toHaveLength(2)
        expect(input.options[1].textContent).toContain('trained')
        const config = management.element.querySelector('textarea')!
        const initial = config.value
        config.value = '{}'
        button('Add to canvas').click()
        await vi.waitFor(() => expect(button('Add to canvas').disabled).toBe(false))
        expect(place).not.toHaveBeenCalled()
        config.value = initial
        input.selectedIndex = 1
        button('Add to canvas').click()
        await vi.waitFor(() => expect(place).toHaveBeenCalledWith(expect.objectContaining({
            composition: {
                pin: consumer.pin,
                configuration: {title: 'Test'},
            },
        }), [expect.objectContaining({
            sourceNodeId: 'source',
            sourcePortId: 'trained',
            targetPortId: 'model',
        })], expect.any(AbortSignal)))
    } finally {
        management.destroy()
    }
})

it('requires a fresh user confirmation and blocks prune while runtime dependencies remain', async () => {
    let runtime = 'conflict'
    const port = vi.fn(async (request: CompositionManagementRequest) => {
        if (request.action === 'search')
            return { items: [{
                entryId: 'test/workflow',
                latestRevision: 1,
                summary: {
                    name: 'Workflow',
                    description: 'Fixture',
                },
            }] }

        if (request.action === 'pruneImpact')
            return {
                digest: runtime === 'conflict' ? 'blocked' : 'clear',
                revisions: [1],
                removesEntry: false,
                logicalBytes: 24,
                reclaimableBytes: 24,
                direct: [{ id: 'saved-view' }],
                indirect: [],
                unknowns: [],
                hasReferences: true,
                runtime: {
                    status: runtime,
                    conflicts: runtime === 'conflict' ? [{ id: 'running-service' }] : [],
                },
            }

        return {}
    })
    const management = new WorkspaceCompositionManagement(document, port)
    document.body.append(management.element)
    const button = (label: string) => [...management.element.querySelectorAll('button')].find(candidate => candidate.textContent?.includes(label))!

    try {
        button('Compositions').click()
        await vi.waitFor(() => expect(button('Workflow')).toBeDefined())
        button('Workflow').click()
        button('Preview deletion impact').click()
        await vi.waitFor(() => expect(management.element.textContent).toContain('running-service'))
        expect(button('Force delete')).toBeDefined()
        expect(button('Force delete').disabled).toBe(true)
        expect(management.element.textContent).toContain('running-service')
        expect(port.mock.calls.some(([request]) => request.action === 'prune')).toBe(false)
        runtime = 'clear'
        button('Preview deletion impact').click()
        await vi.waitFor(() => expect(button('Force delete')?.disabled).toBe(false))
        button('Force delete').click()
        await vi.waitFor(() => expect(port).toHaveBeenCalledWith(expect.objectContaining({
            action: 'prune',
            entryId: 'test/workflow',
            digest: 'clear',
            force: true,
        }), expect.any(AbortSignal)))
    } finally {
        management.destroy()
    }
})
