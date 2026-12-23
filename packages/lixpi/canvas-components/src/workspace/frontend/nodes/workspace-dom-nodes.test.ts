// @vitest-environment happy-dom
import {
    afterEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type CanvasNode,
    type ChartCanvasNode,
    type OperationStatusCanvasNode,
    type ShapeCanvasNode,
} from '@lixpi/constants'
import { mountChart } from '@lixpi/ui-kit/components/chart'
import { WorkspaceDomNodes } from './workspace-dom-nodes.ts'
import { WorkspaceNodeShells } from './workspace-node-shells.ts'

vi.mock('@lixpi/ui-kit/components/chart', () => ({
    mountChart: vi.fn(() => ({ destroy: vi.fn() })),
}))

afterEach(() => {
    document.body.replaceChildren()
    vi.clearAllMocks()
})

const node = (type: CanvasNode['type']): CanvasNode => {
    return {
        nodeId: type,
        type,
        assetId: 'first',
        position: {
            x: 10,
            y: 20,
        },
        dimensions: {
            width: 100,
            height: 80,
        },
        status: 'in-progress',
        operation: 'upload',
    } as CanvasNode
}

const fixture = (readNodes?: () => readonly CanvasNode[]) => {
    const disposed: string[] = []
    const select = vi.fn()
    const shells = new WorkspaceNodeShells({
        document,
        getBounds: node => ({
            ...node.position,
            ...node.dimensions,
        }),
        getLayer: () => 1,
        getZoom: () => 1,
        getResizeSettings: () => ({
            size: 24,
            offset: 12,
            minSize: 12,
            useZoomCompensatedScaling: false,
            zoomScaling: {},
        }),
        consumeSuppressedClick: () => false,
        select,
        toggleSelection() {},
        startDrag() {},
        startResize() {},
        onCreate() {},
        togglePlayback() {},
    })
    const mount = vi.fn((node: CanvasNode) => {
        const {
            nodeEl,
            own,
        } = shells.create(node)
        own(() => void disposed.push(node.nodeId))
        nodeEl.appendChild(document.createElement('input'))

        return nodeEl
    })
    const updateBranch = vi.fn()
    const dom = new WorkspaceDomNodes({
        shells,
        readNodes,
        document: mount,
        capability: mount,
        operation: mount,
        branch: mount,
        updateBranch,
    })

    return {
        dom,
        shells,
        mount,
        select,
        disposed,
        updateBranch,
    }
}

describe('WorkspaceDomNodes', () => {
    it.each(['document', 'capabilityArtifact'] as const)('retains the %s editor through geometry changes and replaces it when its Asset changes', type => {
        const test = fixture()
        const original = node(type)
        const view = test.dom.mount(original)
        document.body.appendChild(view.element)
        const editor = view.element.querySelector('input')!
        editor.value = 'unsaved local edit'
        view.update({
            ...original,
            position: {
                x: 300,
                y: 400,
            },
            dimensions: {
                width: 200,
                height: 150,
            },
        })
        expect(test.mount).toHaveBeenCalledOnce()
        expect(view.element.querySelector('input')).toBe(editor)
        expect(editor.value).toBe('unsaved local edit')
        view.update({
            ...original,
            assetId: 'second',
        } as CanvasNode)
        expect(view.element.querySelector('input')).not.toBe(editor)
        expect(editor.isConnected).toBe(false)
        expect(test.disposed).toEqual([type])
        view.destroy()
        view.destroy()
        expect(test.disposed).toEqual([type, type])
        test.shells.destroy()
    })

    it('refreshes operation content without remounting for geometry alone', () => {
        const test = fixture()
        const original = node('operationStatus') as OperationStatusCanvasNode
        const view = test.dom.mount(original)
        document.body.appendChild(view.element)
        const firstElement = view.element
        view.update({
            ...original,
            position: {
                x: 500,
                y: 600,
            },
        })
        expect(view.element).toBe(firstElement)
        view.update({
            ...original,
            status: 'failed',
            message: 'Upload failed',
        })
        expect(view.element).not.toBe(firstElement)
        expect(view.element.isConnected).toBe(true)
        expect(test.disposed).toEqual(['operationStatus'])
        view.destroy()
        view.update(original)
        expect(test.mount).toHaveBeenCalledTimes(2)
        test.shells.destroy()
    })

    it('refreshes branch content in place and updates the media Asset identity', () => {
        const test = fixture()
        const marker = node('branchLine')
        const branch = test.dom.mount(marker)
        const updated = {
            ...marker,
            generationRequestId: 'next',
        } as CanvasNode
        branch.update(updated)
        expect(test.updateBranch).toHaveBeenCalledWith(updated, branch.element)

        for (const type of ['image', 'video', 'audio', 'mediaDocument'] as const) {
            const media = node(type)
            const view = test.dom.mount(media)
            const element = view.element
            view.update({
                ...media,
                assetId: 'second',
            } as CanvasNode)
            expect(view.element).toBe(element)
            expect(element.dataset.assetId).toBe('second')
            view.destroy()
        }

        branch.destroy()
        test.shells.destroy()
    })

    it('draws a shape as a configured basic node frame and restyles it in place', () => {
        const test = fixture()
        const shape: ShapeCanvasNode = {
            nodeId: 'shape',
            type: 'shape',
            shape: 'rectangle',
            style: {
                fill: '#ffeeaa',
                radius: 12,
                border: {
                    width: 2,
                    style: 'dashed',
                    color: '#112233',
                },
            },
            text: '<svg><circle r="4"></circle></svg>',
            textColor: '#101010',
            position: {
                x: 10,
                y: 20,
            },
            dimensions: {
                width: 240,
                height: 160,
            },
        }
        const view = test.dom.mount(shape)
        document.body.appendChild(view.element)
        const element = view.element
        const label = element.querySelector<HTMLElement>('.workspace-shape-node-text')!

        expect(test.mount).not.toHaveBeenCalled()
        expect(element.classList.contains('canvas-basic-node')).toBe(true)
        expect(element.classList.contains('workspace-shape-node')).toBe(true)
        expect(element.dataset.shape).toBe('rectangle')
        expect(element.style.getPropertyValue('--canvas-basic-node-fill')).toBe('#ffeeaa')
        expect(element.style.getPropertyValue('--canvas-basic-node-radius')).toBe('12px')
        expect(element.style.getPropertyValue('--canvas-basic-node-border-style')).toBe('dashed')
        expect(element.style.getPropertyValue('--canvas-basic-node-text-color')).toBe('#101010')
        // Stored text is shown as text and never parsed as markup.
        expect(label.textContent).toBe(shape.text)
        expect(element.querySelector('svg')).toBeNull()

        view.update({
            ...shape,
            shape: 'ellipse',
            style: {
                fill: null,
                shadow: null,
            },
            text: undefined,
        })

        expect(view.element).toBe(element)
        expect(element.dataset.shape).toBe('ellipse')
        expect(element.style.getPropertyValue('--canvas-basic-node-radius')).toBe('50%')
        expect(element.style.getPropertyValue('--canvas-basic-node-fill')).toBe('transparent')
        expect(element.style.getPropertyValue('--canvas-basic-node-shadow')).toBe('none')
        expect(element.style.getPropertyValue('--canvas-basic-node-border-width')).toBe('')
        expect(label.hidden).toBe(true)

        view.destroy()
        expect(element.isConnected).toBe(false)
        test.shells.destroy()
    })

    it('cleans a shell and its listeners if the content factory fails', () => {
        const test = fixture()
        let partial: HTMLElement | undefined
        test.mount.mockImplementationOnce(node => {
            partial = test.shells.create(node).nodeEl
            document.body.appendChild(partial)

            throw new Error('Editor failed')
        })
        expect(() => test.dom.mount(node('document'))).toThrow('Editor failed')
        expect(partial!.isConnected).toBe(false)
        partial!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        expect(test.select).not.toHaveBeenCalled()
        test.shells.destroy()
    })
})

describe('Workspace chart node content', () => {
    it('keeps the shell mounted while live chart data changes and disposes old plots', () => {
        const source: ChartCanvasNode = {
            nodeId: 'source',
            type: 'chart',
            chart: {
                kind: 'line',
                title: 'Source chart',
                columns: ['Date', 'Count'],
                rows: [['Dec 1', 1]],
            },
            position: {
                x: 10,
                y: 20,
            },
            dimensions: {
                width: 400,
                height: 300,
            },
        }
        const live: ChartCanvasNode = {
            ...source,
            nodeId: 'live',
            chart: {
                ...source.chart,
                kind: 'bar',
                title: 'Live chart',
                definition: {
                    id: 'bar-soft',
                    revision: 3,
                },
                source: { nodeId: source.nodeId },
            },
        }
        let nodes = [source, live]
        const test = fixture(() => nodes)
        const view = test.dom.mount(live)
        document.body.append(view.element)
        const first = vi.mocked(mountChart).mock.results[0]!.value
        expect(vi.mocked(mountChart)).toHaveBeenCalledWith(
            view.element.querySelector('.workspace-chart-content'),
            live.chart,
        )

        nodes = [{
            ...source,
            chart: {
                ...source.chart,
                rows: [['Dec 2', 2]],
            },
        }, live]
        view.update(live)

        expect(first.destroy).toHaveBeenCalledOnce()
        expect(vi.mocked(mountChart)).toHaveBeenLastCalledWith(
            view.element.querySelector('.workspace-chart-content'),
            {
                ...live.chart,
                rows: nodes[0]!.chart.rows,
            },
        )

        const latest = vi.mocked(mountChart).mock.results[1]!.value
        view.update(live)
        expect(latest.destroy).not.toHaveBeenCalled()

        nodes = [live]
        view.update(live)
        expect(latest.destroy).toHaveBeenCalledOnce()
        expect(view.element.textContent).toContain('Live chart data unavailable')
        expect(vi.mocked(mountChart)).toHaveBeenCalledTimes(2)

        nodes = [source, live]
        view.update(live)
        const restored = vi.mocked(mountChart).mock.results[2]!.value
        expect(view.element.textContent).not.toContain('Live chart data unavailable')

        // A new pin redraws the chart even though its data is the same.
        const repinned: ChartCanvasNode = {
            ...live,
            chart: {
                ...live.chart,
                definition: {
                    id: 'bar-soft',
                    revision: 4,
                },
            },
        }
        nodes = [source, repinned]
        view.update(repinned)
        expect(restored.destroy).toHaveBeenCalledOnce()
        expect(vi.mocked(mountChart)).toHaveBeenLastCalledWith(
            view.element.querySelector('.workspace-chart-content'),
            repinned.chart,
        )

        const pinned = vi.mocked(mountChart).mock.results[3]!.value
        view.destroy()
        expect(pinned.destroy).toHaveBeenCalledOnce()
    })
})
