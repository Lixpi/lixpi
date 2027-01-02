// @vitest-environment happy-dom
import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type CanvasState,
} from '@lixpi/constants'
import {
    WorkspaceCanvasSelection,
    type WorkspaceCanvasSelectionPorts,
} from './workspace-canvas-selection.ts'

describe('WorkspaceCanvasSelection', () => {
    const fixture = () => {
        const pane = document.createElement('div')
        const viewport = document.createElement('div')
        const nodeElement = document.createElement('div')
        nodeElement.dataset.nodeId = 'image-1'
        viewport.append(nodeElement)
        pane.append(viewport)
        let nodeIds = new Set<string>()
        let fromMarquee = false
        const selection = {
            get nodeIds() {
                return nodeIds
            },
            get fromMarquee() {
                return fromMarquee
            },
            replace: (next: Set<string>, nextFromMarquee = false) => {
                const previous = nodeIds
                nodeIds = next
                fromMarquee = nextFromMarquee

                return previous
            },
            toggle: (nodeId: string) => {
                const previous = nodeIds
                nodeIds = new Set(nodeIds)

                if (nodeIds.has(nodeId))
                    nodeIds.delete(nodeId)
                else
                    nodeIds.add(nodeId)

                return previous
            },
            clear: () => {
                nodeIds = new Set()
                fromMarquee = false
            },
        }
        const setSelectedImageNodes = vi.fn()
        const setMarqueeRect = vi.fn()
        const setMarquee = vi.fn()
        const getHealth = vi.fn(() => 'initializing')
        let marquee!: Parameters<WorkspaceCanvasSelectionPorts['runtime']['installMarquee']>[0]
        const showNode = vi.fn()
        const state = {
            nodes: [{
                nodeId: 'image-1',
                type: 'image',
                assetId: 'asset-1',
                position: {
                    x: 0,
                    y: 0,
                },
                dimensions: {
                    width: 10,
                    height: 10,
                },
            }],
            edges: [],
            viewport: {
                x: 0,
                y: 0,
                zoom: 1,
            },
        } as CanvasState
        const owner = new WorkspaceCanvasSelection({
            pane,
            viewport,
            runtime: {
                selection,
                installSelectionOverlay: () => ({
                    setGroup: vi.fn(),
                    setMarquee,
                    reset: vi.fn(),
                    contains: () => false,
                }),
                installMarquee: options => {
                    marquee = options

                    return {
                        active: false,
                        bounds: null,
                        cancel: vi.fn(),
                    }
                },
            },
            media: {
                setSelectedImageNodes,
                setSelectionOverlayBounds: vi.fn(),
                setMarqueeRect,
                getHealth,
            },
            layers: { bringToFront: vi.fn() },
            getState: () => state,
            getNodeWorldPosition: node => node.position,
            getNodeGeometryOverride: () => undefined,
            getConnections: () => null,
            lockPan: () => vi.fn(),
            startGroupDrag: vi.fn(),
            suppressPaneClick: vi.fn(),
            addContext: vi.fn(),
            scheduleEdges: vi.fn(),
            menu: {
                showNode,
                showEdge: vi.fn(),
                hide: vi.fn(),
                repositionNode: vi.fn(),
                repositionEdge: vi.fn(),
            },
        } as WorkspaceCanvasSelectionPorts)

        return {
            owner,
            nodeElement,
            setSelectedImageNodes,
            showNode,
            getHealth,
            marquee,
            setMarqueeRect,
            setMarquee,
        }
    }

    it('draws a single marquee when the renderer starts or becomes unavailable during a drag', () => {
        const {
            getHealth,
            marquee,
            setMarqueeRect,
            setMarquee,
        } = fixture()
        const bounds = {
            x: 2,
            y: 3,
            width: 80,
            height: 60,
        }
        marquee.onStart()
        marquee.onChange(bounds)
        expect(setMarqueeRect).toHaveBeenLastCalledWith(null)
        expect(setMarquee).toHaveBeenLastCalledWith(bounds)

        getHealth.mockReturnValue('ready')
        marquee.onChange(bounds)
        expect(setMarqueeRect).toHaveBeenLastCalledWith(bounds)
        expect(setMarquee).toHaveBeenLastCalledWith(null)

        getHealth.mockReturnValue('failed')
        marquee.onChange(bounds)
        expect(setMarqueeRect).toHaveBeenLastCalledWith(null)
        expect(setMarquee).toHaveBeenLastCalledWith(bounds)

        marquee.onEnd(true)
        expect(setMarqueeRect).toHaveBeenLastCalledWith(null)
        expect(setMarquee).toHaveBeenLastCalledWith(null)
    })

    it('filters missing nodes and reflects single-node selection in DOM and media ports', () => {
        const {
            owner,
            nodeElement,
            setSelectedImageNodes,
            showNode,
        } = fixture()
        owner.setNodes(new Set([
            'missing',
            'image-1',
        ]))

        expect([...owner.selection.nodeIds]).toEqual(['image-1'])
        expect(nodeElement.classList.contains('is-selected')).toBe(true)
        expect(setSelectedImageNodes).toHaveBeenCalledWith(owner.selection.nodeIds)
        expect(showNode).toHaveBeenCalledWith('image-1')
    })
})
