// @vitest-environment happy-dom
import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    CanvasController,
    type CanvasOptions,
} from './canvas-controller.ts'
import {
    NodeRegistry,
    type ComponentContext,
} from './node-registry.ts'
import { ConnectionManager } from '../connectors/connection-manager.ts'
import {
    type CanvasIntent,
    type EngineNode,
    type NodeGeometryPolicy,
    type SceneSnapshot,
} from '../../shared/index.ts'

const renderers = vi.hoisted(() => [] as any[])
const rendererInitialization = vi.hoisted(() => ({ value: true }))
vi.mock('../rendering/canvas-renderer.ts', () => ({
    CanvasRenderer: class {
        ready = Promise.resolve(rendererInitialization.value)
        scopes: AbortController[] = []
        resize = vi.fn()
        setViewport = vi.fn()
        destroy = vi.fn(() => {
            for (const scope of this.scopes) scope.abort()
        })
        constructor() {
            renderers.push(this)
        }
        createScope() {
            const abort = new AbortController()
            this.scopes.push(abort)

            return {
                signal: abort.signal,
                destroy: () => abort.abort(),
                resources: {
                    createGroup: vi.fn(() => ({})),
                    createPath: vi.fn(() => ({})),
                    updatePath: vi.fn(),
                    setVisible: vi.fn(),
                    updateGroup: vi.fn(),
                    release: vi.fn(),
                },
                media: {},
                layers: {},
                requestFrame: vi.fn(),
                invalidate: vi.fn(),
            }
        }
    },
}))

const geometry: NodeGeometryPolicy = {
    movable: true,
    resize: {
        min: {
            width: 20,
            height: 20,
        },
        max: {
            width: 200,
            height: 200,
        },
        preserveAspectRatio: false,
    },
    measure: node => {
        const bounds = {
            ...node.position,
            ...node.dimensions,
        }

        return {
            visualBounds: bounds,
            hitBounds: bounds,
            selectionBounds: {
                ...bounds,
                height: bounds.height + 20,
            },
            collisionBounds: bounds,
            connectorBounds: bounds,
        }
    },
}
const connectorSettings = {
    lineCurve: 'straight' as const,
    useZoomCompensatedScaling: false,
    scaling: {
        strokeWidth: 2,
        markerSize: 12,
        markerOffset: {
            source: 0,
            target: 0,
        },
        clickAreaWidth: 12,
        zoomScaling: { minZoom: 0.1 },
    },
    proximityConnectThreshold: 40,
    menuConnectionSnapRadius: 30,
    autoAlign: {
        minSlideHeight: 60,
        edgeMargin: 0.1,
    },
    styles: {
        lineDefaultColor: '#000000',
        lineFocusColor: '#ffffff',
    },
}
const node = (nodeId: string, x = 20, parentId?: string): EngineNode => {
    return {
        nodeId,
        type: 'note',
        ports: [],
        data: null,
        parentId,
        position: {
            x,
            y: 20,
        },
        dimensions: {
            width: 100,
            height: 80,
        },
    }
}
const snapshot = (nodes: EngineNode[], sceneKey = 'board'): SceneSnapshot => {
    return {
        nodes,
        sceneKey,
        revision: '1',
        edges: [],
    }
}
const canvases: CanvasController[] = []
const fixture = (nodes = [node('a')], overrides: Partial<CanvasOptions> = {}) => {
    const root = overrides.root ?? document.createElement('div')
    document.body.appendChild(root)
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        width: 600,
        height: 400,
        right: 600,
        bottom: 400,
    } as DOMRect)
    const contexts = new Map<string, ComponentContext>()
    const registry = new NodeRegistry().register({
        type: 'note',
        geometry,
        mount: (node, context) => {
            contexts.set(node.nodeId, context)

            return {
                update: vi.fn(),
                setGeometry: vi.fn(),
                setSelected: vi.fn(),
                setVisible: vi.fn(),
                destroy: vi.fn(),
            }
        },
    })
    const onIntent = vi.fn<(intent: CanvasIntent) => void>()
    const onError = vi.fn()
    const canvas = new CanvasController({
        root,
        scene: snapshot(nodes),
        viewport: {
            x: 0,
            y: 0,
            zoom: 1,
        },
        registry,
        onIntent,
        onError,
        ...overrides,
    })
    canvases.push(canvas)
    const pane = root.querySelector('.canvas-engine-pane') as HTMLElement
    vi.spyOn(pane, 'getBoundingClientRect').mockImplementation(() => root.getBoundingClientRect())

    return {
        canvas,
        root,
        pane,
        contexts,
        onIntent,
        onError,
    }
}
const mouse = (target: EventTarget, type: string, x: number, y: number, extra: MouseEventInit = {}) => {
    target.dispatchEvent(new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: x,
        clientY: y,
        ...extra,
    }))
}
beforeEach(() => {
    vi.stubGlobal(
        'ResizeObserver',
        class {
            observe() {}
            disconnect() {}
        },
    )
    renderers.length = 0
    rendererInitialization.value = true
})
afterEach(() => {
    for (const canvas of canvases.splice(0)) canvas.destroy()

    document.body.replaceChildren()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
})

describe('CanvasController', () => {
    it('hides resize handles when the node geometry does not allow resizing', () => {
        const registry = new NodeRegistry().register({
            type: 'note',
            geometry: {
                ...geometry,
                resize: undefined,
            },
            mount: () => ({
                update: vi.fn(),
                setGeometry: vi.fn(),
                setSelected: vi.fn(),
                setVisible: vi.fn(),
                destroy: vi.fn(),
            }),
        })
        const {
            canvas,
            root,
        } = fixture([node('a')], { registry })
        canvas.setSelected(['a'])
        expect(root.querySelectorAll('.canvas-resize-handle')).toHaveLength(0)
    })

    it('hands native pointer input to a node drag when the compatibility mouse press takes its lock', () => {
        const {
            root,
            contexts,
            onIntent,
        } = fixture()
        const content = contexts.get('a')!.contentRoot
        content.dispatchEvent(new PointerEvent('pointerdown', {
            bubbles: true,
            pointerId: 1,
            pointerType: 'mouse',
            buttons: 1,
            clientX: 30,
            clientY: 30,
        }))
        mouse(content, 'mousedown', 30, 30)
        root.dispatchEvent(new PointerEvent('pointermove', {
            bubbles: true,
            pointerId: 1,
            pointerType: 'mouse',
            buttons: 1,
            clientX: 60,
            clientY: 50,
        }))
        mouse(document, 'mousemove', 60, 50)
        root.dispatchEvent(new PointerEvent('pointerup', {
            bubbles: true,
            pointerId: 1,
            pointerType: 'mouse',
            clientX: 60,
            clientY: 50,
        }))
        mouse(document, 'mouseup', 60, 50)
        expect(onIntent.mock.calls.map(([intent]) => intent.kind)).toEqual(['geometry'])
    })

    it('pans through native middle-button input without starting a marquee or node drag', () => {
        const {
            root,
            onIntent,
        } = fixture()
        root.dispatchEvent(new PointerEvent('pointerdown', {
            bubbles: true,
            pointerId: 1,
            pointerType: 'mouse',
            button: 1,
            buttons: 4,
            clientX: 30,
            clientY: 30,
        }))
        mouse(root, 'mousedown', 30, 30, { button: 1 })
        root.dispatchEvent(new PointerEvent('pointermove', {
            bubbles: true,
            pointerId: 1,
            pointerType: 'mouse',
            buttons: 4,
            clientX: 60,
            clientY: 50,
        }))
        mouse(document, 'mousemove', 60, 50, { buttons: 4 })
        root.dispatchEvent(new PointerEvent('pointerup', {
            bubbles: true,
            pointerId: 1,
            pointerType: 'mouse',
            button: 1,
            clientX: 60,
            clientY: 50,
        }))
        mouse(document, 'mouseup', 60, 50, { button: 1 })
        expect(onIntent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            kind: 'viewport',
            viewport: {
                x: 30,
                y: 20,
                zoom: 1,
            },
        }))
    })

    it('delivers connection fractions to a custom adapter without emitting a second mutation', () => {
        const {
            canvas,
            onIntent,
        } = fixture([node('a', 300), node('b', 410)], { interaction: false })
        const onEdgesChange = vi.fn()
        const controls = canvas.installConnections({
            settings: connectorSettings,
            onEdgesChange,
            policy: { canConnectProximity: () => true },
        })
        controls.checkProximity('a', {
            x: 300,
            y: 20,
        }, {
            width: 100,
            height: 80,
        })
        controls.render()
        controls.commitProximityConnection()
        expect(onEdgesChange).toHaveBeenCalledWith([expect.objectContaining({
            sourceNodeId: 'a',
            targetNodeId: 'b',
            sourceT: 0.5,
            targetT: 0.5,
        })])
        expect(onIntent).not.toHaveBeenCalled()
        expect(() => canvas.installConnections({ settings: connectorSettings })).toThrow('already installed')
    })

    it('forwards updated connector settings to the installed manager', () => {
        const {
            canvas,
        } = fixture([node('a', 300), node('b', 410)], { interaction: false })
        const controls = canvas.installConnections({
            settings: connectorSettings,
        })
        const updateSettings = vi.spyOn(controls, 'updateSettings')
        const settings = structuredClone(connectorSettings)

        settings.scaling.strokeWidth = 8
        canvas.setConnectionSettings(settings)

        expect(updateSettings).toHaveBeenCalledOnce()
        expect(updateSettings).toHaveBeenCalledWith(settings)
        canvas.destroy()
    })

    it('releases a failed connection installation and allows a clean retry', () => {
        const { canvas } = fixture(undefined, { interaction: false })
        const source = {
            ...node('a'),
            ports: [{
                id: 'right',
                role: 'output' as const,
                direction: 'right' as const,
                anchor: {
                    x: 100,
                    y: 40,
                },
            }],
        }
        const target = {
            ...node('b', 300),
            ports: [{
                id: 'left',
                role: 'input' as const,
                direction: 'left' as const,
                anchor: {
                    x: 0,
                    y: 40,
                },
            }],
        }
        canvas.setScene({
            ...snapshot([source, target]),
            edges: [{
                edgeId: 'edge',
                source: {
                    nodeId: 'a',
                    portId: 'right',
                },
                target: {
                    nodeId: 'b',
                    portId: 'left',
                },
                path: 'straight',
                data: null,
            }],
        })
        const renderer = renderers.at(-1)!
        const before = renderer.scopes.length
        expect(() =>
            canvas.installConnections({
                settings: connectorSettings,
                policy: {
                    additionalGeometry: () => {
                        throw new Error('Invalid projection')
                    },
                },
            })
        ).toThrow('Invalid projection')
        expect(renderer.scopes.slice(before).every((scope: AbortController) => scope.signal.aborted)).toBe(true)
        const controls = canvas.installConnections({ settings: connectorSettings })
        expect(controls.flowId).toBeTruthy()
        canvas.destroy()
        expect(() => canvas.installConnections({ settings: connectorSettings })).toThrow('disposed')
    })

    it('owns custom input controls and keeps renderer placement separate from the input root', () => {
        const root = document.createElement('div')
        const renderRoot = document.createElement('div')
        const overlayRoot = document.createElement('div')
        root.append(renderRoot, overlayRoot)
        const {
            canvas,
            contexts,
        } = fixture(undefined, {
            root,
            renderRoot,
            overlayRoot,
            interaction: false,
        })
        expect(renderRoot.querySelector('.canvas-engine-pane')).not.toBeNull()
        const viewport = canvas.installViewport({ onTransformChange: vi.fn() })
        const release = viewport.lock()
        expect(viewport.locked).toBe(true)
        release()
        const overlay = canvas.installSelectionOverlay({ marquee: {
            borderColor: '#000000',
            backgroundColor: 'transparent',
        } })
        const bounds = {
            x: 1,
            y: 2,
            width: 300,
            height: 200,
        }
        overlay.setGroup(bounds)
        canvas.setSelected(['a'])
        expect(overlayRoot.querySelector<HTMLElement>('.canvas-selection-group')!.style.width).toBe('300px')
        const onDelete = vi.fn(() => true)
        canvas.installKeyboard({
            onDelete,
            onEscape: vi.fn(),
        })
        contexts.get('a')!.contentRoot.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Delete',
            bubbles: true,
        }))
        expect(onDelete).toHaveBeenCalledOnce()
        const marquee = canvas.installMarquee({
            onStart() {},
            onChange() {},
            onEnd() {},
            onCancel() {},
        })
        expect(() => canvas.installViewport({ onTransformChange: vi.fn() })).toThrow('already installed')
        expect(() => canvas.installKeyboard({
            onDelete,
            onEscape: vi.fn(),
        })).toThrow('already installed')
        canvas.destroy()
        root.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Delete',
            bubbles: true,
        }))
        expect(onDelete).toHaveBeenCalledOnce()
        expect(() => marquee.start(new MouseEvent('mousedown'))).toThrow('disposed')
        expect(renderRoot.children).toHaveLength(0)
        expect(overlayRoot.children).toHaveLength(0)
        expect(() => canvas.installViewport({ onTransformChange: vi.fn() })).toThrow('disposed')
    })

    it('routes custom drag and resize through its geometry scopes and cancels them with the scene', () => {
        const {
            canvas,
            root,
        } = fixture(undefined, { interaction: false })
        const changes: Array<{
            x: number
            y: number
        }> = []
        const end = vi.fn()
        const cancel = vi.fn()
        const event = new MouseEvent('mousedown', {
            button: 0,
            clientX: 30,
            clientY: 30,
        })
        canvas.startNodeDrag({
            event,
            targets: [{
                nodeId: 'a',
                bounds: canvas.scene.getWorldBounds('a')!,
            }],
            onChange: bounds => {
                expect(canvas.scene.getWorldBounds('a')).toEqual(bounds.get('a'))
                changes.push({
                    x: bounds.get('a')!.x,
                    y: bounds.get('a')!.y,
                })
            },
            onEnd: end,
            onCancel: cancel,
        })
        mouse(document, 'mousemove', 60, 70)
        expect(changes).toEqual([{
            x: 50,
            y: 60,
        }])
        canvas.setScene(snapshot([node('a')], 'next'))
        expect(cancel).toHaveBeenCalledExactlyOnceWith('scene-change')
        mouse(document, 'mouseup', 70, 80)
        expect(end).not.toHaveBeenCalled()
        expect(canvas.scene.getWorldBounds('a')).toMatchObject({
            x: 20,
            y: 20,
        })
        canvas.startNodeResize({
            event,
            target: {
                nodeId: 'a',
                bounds: canvas.scene.getWorldBounds('a')!,
            },
            handle: 'bottom-right',
            constraints: {
                min: {
                    width: 1,
                    height: 1,
                },
                preserveAspectRatio: false,
            },
            onChange() {},
            onEnd: end,
            onCancel: cancel,
        })
        mouse(document, 'mousemove', 50, 60)
        expect(canvas.scene.getWorldBounds('a')).toMatchObject({
            width: 120,
            height: 110,
        })
        canvas.destroy()
        expect(cancel).toHaveBeenLastCalledWith('destroyed')
        mouse(root, 'mouseup', 50, 60)
        expect(end).not.toHaveBeenCalled()
    })

    it('handles nodes mounted in an explicit overlay root inside the canvas', () => {
        const root = document.createElement('div')
        const overlayRoot = document.createElement('div')
        root.appendChild(overlayRoot)
        document.body.appendChild(root)
        const {
            canvas,
            contexts,
            onIntent,
        } = fixture(undefined, {
            root,
            overlayRoot,
        })
        mouse(contexts.get('a')!.contentRoot, 'mousedown', 30, 30)
        mouse(document, 'mousemove', 60, 50)
        mouse(document, 'mouseup', 60, 50)
        expect(onIntent).toHaveBeenCalledWith(expect.objectContaining({
            kind: 'geometry',
            changes: [
                {
                    nodeId: 'a',
                    position: {
                        x: 50,
                        y: 40,
                    },
                    dimensions: {
                        width: 100,
                        height: 80,
                    },
                },
            ],
        }))
        canvas.destroy()
        expect(overlayRoot.children).toHaveLength(0)
        onIntent.mockClear()
        mouse(overlayRoot, 'mousedown', 30, 30)
        mouse(document, 'mousemove', 90, 90)
        mouse(document, 'mouseup', 90, 90)
        expect(onIntent).not.toHaveBeenCalled()
    })

    it('passes opaque edge data and the owned node root to connector policies', () => {
        const sourceAnchorT = vi.fn(() => 0.25)
        const targetMarker = vi.fn((_node, _selected, _edge) => 'none' as const)
        const first = {
            ...node('a'),
            ports: [{
                id: 'out',
                role: 'output' as const,
                direction: 'right' as const,
                anchor: {
                    x: 100,
                    y: 40,
                },
            }],
        }
        const second = {
            ...node('b', 300),
            ports: [{
                id: 'in',
                role: 'input' as const,
                direction: 'left' as const,
                anchor: {
                    x: 0,
                    y: 40,
                },
            }],
        }
        const data = { contentId: 'paragraph-1' }
        const {
            canvas,
            contexts,
            onError,
        } = fixture([first, second], {
            scene: {
                ...snapshot([first, second]),
                edges: [{
                    edgeId: 'a-b',
                    source: {
                        nodeId: 'a',
                        portId: 'out',
                    },
                    target: {
                        nodeId: 'b',
                        portId: 'in',
                    },
                    path: 'straight',
                    bendPoints: [{
                        x: 180,
                        y: -40,
                    }],
                    data,
                }],
            },
            connectors: {
                settings: connectorSettings,
                policy: {
                    sourceAnchorT,
                    targetMarker,
                    isCentered: () => false,
                },
            },
        })
        expect(sourceAnchorT).toHaveBeenCalledWith(expect.objectContaining({ data }), contexts.get('a')!.contentRoot)
        expect(targetMarker).toHaveBeenCalledWith(
            expect.objectContaining({ nodeId: 'b' }),
            false,
            expect.objectContaining({
                edgeId: 'a-b',
                sourceNodeId: 'a',
                targetNodeId: 'b',
                bendPoints: [{
                    x: 180,
                    y: -40,
                }],
                data,
            }),
        )
        expect(onError).not.toHaveBeenCalled()
        const previousRoot = contexts.get('a')!.contentRoot
        canvas.setScene(snapshot([]))
        canvas.setScene(snapshot([first]))
        expect(contexts.get('a')!.contentRoot).not.toBe(previousRoot)
        expect(previousRoot.isConnected).toBe(false)
    })

    it('projects floating endpoint overrides with stored ports and resets endpoint motion on a scene switch', () => {
        const targetMarker = vi.fn((_node, _selected, _edge) => 'none' as const)
        const reset = vi.spyOn(ConnectionManager.prototype, 'resetEndpointMotion')
        const first = {
            ...node('a'),
            ports: [{
                id: 'out',
                role: 'output' as const,
                direction: 'right' as const,
                anchor: {
                    x: 100,
                    y: 40,
                },
            }],
        }
        const second = {
            ...node('b', 300),
            ports: [{
                id: 'in',
                role: 'input' as const,
                direction: 'left' as const,
                anchor: {
                    x: 0,
                    y: 40,
                },
            }],
        }
        const scene = (sceneKey: string): SceneSnapshot => ({
            ...snapshot([first, second], sceneKey),
            edges: [{
                edgeId: 'a-b',
                source: {
                    nodeId: 'a',
                    portId: 'out',
                },
                target: {
                    nodeId: 'b',
                    portId: 'in',
                },
                path: 'straight',
                floatingEndpoints: 'side-center',
                data: null,
            }],
        })
        const {
            canvas,
            onError,
        } = fixture([first, second], {
            scene: scene('board'),
            connectors: {
                settings: {
                    ...connectorSettings,
                    floatingEndpoints: { mode: 'off' },
                },
                policy: { targetMarker },
            },
        })

        expect(targetMarker).toHaveBeenLastCalledWith(
            expect.objectContaining({ nodeId: 'b' }),
            false,
            expect.objectContaining({
                sourceHandle: 'out',
                targetHandle: 'in',
                floatingEndpoints: 'side-center',
            }),
        )
        // Construction adopts the first scene, which is itself a scene switch.
        reset.mockClear()
        canvas.setScene(scene('board'))
        expect(reset).not.toHaveBeenCalled()
        canvas.setScene(scene('other'))
        expect(reset).toHaveBeenCalledOnce()
        expect(targetMarker).toHaveBeenLastCalledWith(
            expect.anything(),
            false,
            expect.objectContaining({ floatingEndpoints: 'side-center' }),
        )
        expect(onError).not.toHaveBeenCalled()
    })

    it('disposes input, scene and extension scopes when renderer initialization fails', async () => {
        rendererInitialization.value = false
        const release = vi.fn()
        const {
            canvas,
            root,
            contexts,
            onIntent,
        } = fixture(undefined, { extensions: [{
            id: 'extension',
            mount: () => release,
        }] })
        expect(await canvas.ready).toBe(false)
        expect(root.children).toHaveLength(0)
        expect(contexts.get('a')!.signal.aborted).toBe(true)
        expect(release).toHaveBeenCalledOnce()
        mouse(contexts.get('a')!.contentRoot, 'mousedown', 30, 30)
        mouse(document, 'mousemove', 90, 90)
        mouse(document, 'mouseup', 90, 90)
        expect(onIntent).not.toHaveBeenCalled()
    })

    it('connects named ports through owned DOM handles and reports neutral endpoints', () => {
        const first = {
            ...node('a'),
            ports: [{
                id: 'out',
                role: 'output' as const,
                direction: 'right' as const,
                anchor: {
                    x: 100,
                    y: 40,
                },
            }],
        }
        const second = {
            ...node('b', 300),
            ports: [{
                id: 'in',
                role: 'input' as const,
                direction: 'left' as const,
                anchor: {
                    x: 0,
                    y: 40,
                },
            }],
        }
        const {
            root,
            onIntent,
            onError,
        } = fixture([first, second], {
            connectors: {
                settings: {
                    lineCurve: 'straight',
                    useZoomCompensatedScaling: false,
                    scaling: {
                        strokeWidth: 2,
                        markerSize: 12,
                        markerOffset: {
                            source: 0,
                            target: 0,
                        },
                        clickAreaWidth: 12,
                        zoomScaling: { minZoom: 0.1 },
                    },
                    proximityConnectThreshold: 40,
                    menuConnectionSnapRadius: 30,
                    autoAlign: {
                        minSlideHeight: 60,
                        edgeMargin: 0.1,
                    },
                    styles: {
                        lineDefaultColor: '#000000',
                        lineFocusColor: '#ffffff',
                    },
                },
            },
        })
        mouse(root.querySelector('[data-canvas-port-id="out"]')!, 'mousedown', 120, 60)
        mouse(document, 'mousemove', 300, 60)
        mouse(document, 'mouseup', 300, 60)
        expect(onIntent).toHaveBeenCalledExactlyOnceWith({
            kind: 'connect',
            sceneKey: 'board',
            source: {
                nodeId: 'a',
                portId: 'out',
            },
            target: {
                nodeId: 'b',
                portId: 'in',
            },
        })
        expect(onError).not.toHaveBeenCalled()
    })

    it('cleans partial controller construction when observing its root fails', () => {
        const disconnect = vi.fn()
        vi.stubGlobal(
            'ResizeObserver',
            class {
                observe() {
                    throw new Error('observe failed')
                }
                disconnect = disconnect
            },
        )
        expect(() => fixture()).toThrow('observe failed')
        expect(document.querySelector('.canvas-engine-pane')).toBeNull()
        expect(renderers.at(-1).destroy).toHaveBeenCalledOnce()
        expect(renderers.at(-1).scopes.every((scope: AbortController) => scope.signal.aborted)).toBe(true)
        expect(disconnect).toHaveBeenCalledOnce()
    })

    it('commits parent-relative group movement through an intent without mutating host state', () => {
        const nodes = [node('parent', 100), node('child', 10, 'parent')]
        const {
            canvas,
            contexts,
            onIntent,
        } = fixture(nodes, { viewport: {
            x: 0,
            y: 0,
            zoom: 2,
        } })
        canvas.setSelected(['parent', 'child'])
        mouse(contexts.get('parent')!.contentRoot, 'mousedown', 200, 40)
        mouse(document, 'mousemove', 240, 80)
        expect(canvas.scene.getNodeGeometry('parent')!.worldBounds.x).toBe(120)
        expect(canvas.scene.getNodeGeometry('child')!.worldBounds.x).toBe(130)
        mouse(document, 'mouseup', 240, 80)
        expect(onIntent).toHaveBeenCalledWith({
            kind: 'geometry',
            sceneKey: 'board',
            revision: '1',
            changes: [
                {
                    nodeId: 'parent',
                    position: {
                        x: 120,
                        y: 40,
                    },
                    dimensions: {
                        width: 100,
                        height: 80,
                    },
                },
            ],
        })
        expect(nodes[0].position.x).toBe(100)
        expect(canvas.scene.getNodeGeometry('parent')!.worldBounds.x).toBe(100)
    })

    it('uses selection footprints for marquee and keeps two canvases independent', () => {
        const first = fixture()
        const second = fixture()
        mouse(first.pane, 'mousedown', 5, 110)
        mouse(document, 'mousemove', 60, 125)
        expect(first.canvas.selection.has('a')).toBe(true)
        expect(second.canvas.selection.has('a')).toBe(false)
        mouse(document, 'mouseup', 60, 125)
        expect(first.canvas.selection.fromMarquee).toBe(true)
        first.canvas.destroy()
        expect(first.root.children).toHaveLength(0)
        expect(second.contexts.get('a')!.signal.aborted).toBe(false)
        expect(second.root.querySelector('[data-canvas-node-id="a"]')).not.toBeNull()
    })

    it('cancels pending geometry on scene replacement without committing into the next scene', () => {
        const {
            canvas,
            contexts,
            onIntent,
        } = fixture()
        mouse(contexts.get('a')!.contentRoot, 'mousedown', 30, 30)
        mouse(document, 'mousemove', 60, 50)
        canvas.setScene(snapshot([node('a', 300)], 'next'))
        mouse(document, 'mouseup', 80, 80)
        expect(onIntent).not.toHaveBeenCalled()
        expect(canvas.scene.getNodeGeometry('a')!.worldBounds.x).toBe(300)
        expect(canvas.selection.nodeIds.size).toBe(0)
    })

    it('accepts same-scene updates during a drag and commits against the latest revision', () => {
        const {
            canvas,
            contexts,
            onIntent,
        } = fixture()
        mouse(contexts.get('a')!.contentRoot, 'mousedown', 30, 30)
        mouse(document, 'mousemove', 60, 50)
        canvas.setScene({
            ...snapshot([node('a'), node('b', 300)]),
            revision: '2',
        })
        expect(canvas.scene.getNodeGeometry('a')!.worldBounds.x).toBe(50)
        mouse(document, 'mouseup', 60, 50)
        expect(onIntent).toHaveBeenCalledWith(expect.objectContaining({
            kind: 'geometry',
            revision: '2',
        }))
    })

    it('resizes within the registered constraints and does not turn editor input into a drag', () => {
        const {
            canvas,
            root,
            contexts,
            onIntent,
        } = fixture()
        const input = document.createElement('textarea')
        contexts.get('a')!.contentRoot.appendChild(input)
        mouse(input, 'mousedown', 30, 30)
        mouse(document, 'mousemove', 80, 80)
        mouse(document, 'mouseup', 80, 80)
        expect(onIntent).not.toHaveBeenCalled()
        canvas.setSelected(['a'])
        mouse(root.querySelector('[data-corner="bottom-right"]')!, 'mousedown', 120, 100)
        mouse(document, 'mousemove', 900, 900)
        mouse(document, 'mouseup', 900, 900)
        expect(onIntent).toHaveBeenCalledWith(expect.objectContaining({
            kind: 'geometry',
            changes: [{
                nodeId: 'a',
                position: {
                    x: 20,
                    y: 20,
                },
                dimensions: {
                    width: 200,
                    height: 200,
                },
            }],
        }))
    })

    it('releases extension resources after failed mounts and disposes only the selected extension', () => {
        const {
            canvas,
            root,
        } = fixture()
        const disposed = vi.fn()
        let failedContext: any
        expect(() =>
            canvas.installExtension({
                id: 'failure',
                mount: context => {
                    failedContext = context
                    const overlay = document.createElement('div')
                    overlay.dataset.extension = 'failure'
                    context.mountOverlay(overlay, 'screen')

                    throw new Error('mount failed')
                },
            })
        ).toThrow('mount failed')
        expect(failedContext.signal.aborted).toBe(true)
        expect(root.querySelector('[data-extension="failure"]')).toBeNull()
        const release = canvas.installExtension({
            id: 'retained',
            mount: () => disposed,
        })
        expect(() => canvas.installExtension({
            id: 'retained',
            mount: () => () => {},
        })).toThrow('duplicate')
        release()
        release()
        expect(disposed).toHaveBeenCalledOnce()
        expect(() => canvas.installExtension({
            id: 'retained',
            mount: () => () => {},
        })).not.toThrow()
    })

    it('leaves the accepted scene and DOM intact after invalid updates', () => {
        const {
            canvas,
            contexts,
        } = fixture()
        const initial = contexts.get('a')!
        expect(() => canvas.setScene(snapshot([node('duplicate'), node('duplicate')], 'bad'))).toThrow()
        expect(canvas.scene.scene.sceneKey).toBe('board')
        expect(initial.signal.aborted).toBe(false)
        expect(() => canvas.setViewport({
            x: 0,
            y: 0,
            zoom: 0,
        })).toThrow()
        expect(canvas.scene.viewport.zoom).toBe(1)
    })

    it('supports a presentation-only host without installing node interaction targets', () => {
        const {
            canvas,
            contexts,
            root,
            onIntent,
        } = fixture(undefined, { interaction: false })
        mouse(contexts.get('a')!.contentRoot, 'mousedown', 30, 30)
        mouse(document, 'mousemove', 100, 100)
        mouse(document, 'mouseup', 100, 100)
        expect(onIntent).not.toHaveBeenCalled()
        expect(root.querySelector('.canvas-node-handles')).toBeNull()
        canvas.setViewport({
            x: 20,
            y: 10,
            zoom: 2,
        })
        expect(canvas.scene.viewport.zoom).toBe(2)
    })
})

// =============================================================================
// PRESENTATION FLAGS
// =============================================================================

const pointer = (target: EventTarget, type: string, x: number, y: number, extra: PointerEventInit = {}) => {
    target.dispatchEvent(new PointerEvent(type, {
        bubbles: true,
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        button: 0,
        buttons: type === 'pointerup' ? 0 : 1,
        clientX: x,
        clientY: y,
        ...extra,
    }))
}
const pressAndMove = (start: EventTarget, root: HTMLElement, from: number, to: number) => {
    pointer(start, 'pointerdown', from, from)
    mouse(start, 'mousedown', from, from)
    pointer(root, 'pointermove', to, to)
    mouse(document, 'mousemove', to, to)
    pointer(root, 'pointerup', to, to)
    mouse(document, 'mouseup', to, to)
}
const linkedNodes = (): EngineNode[] => ['a', 'b'].map(
    (nodeId, index) => ({
        ...node(nodeId, 20 + index * 40),
        ports: [
            {
                id: 'left',
                role: 'both' as const,
                direction: 'left' as const,
                anchor: {
                    x: 0,
                    y: 40,
                },
            },
            {
                id: 'right',
                role: 'both' as const,
                direction: 'right' as const,
                anchor: {
                    x: 100,
                    y: 40,
                },
            },
        ],
    }),
)
const linkedScene = (): SceneSnapshot => ({
    ...snapshot(linkedNodes()),
    edges: [{
        edgeId: 'a-b',
        source: {
            nodeId: 'a',
            portId: 'right',
        },
        target: {
            nodeId: 'b',
            portId: 'left',
        },
        path: 'horizontal-bezier',
        data: null,
    }],
})

describe('CanvasController presentation flags', () => {
    it('pans from a node press while content is locked and moves the node again once unlocked', () => {
        const {
            canvas,
            root,
            contexts,
            onIntent,
        } = fixture(undefined, { locked: true })
        expect(root.dataset.canvasLocked).toBe('true')
        pressAndMove(contexts.get('a')!.contentRoot, root, 30, 60)
        expect(onIntent.mock.calls.map(([intent]) => intent.kind)).toEqual(['viewport'])

        onIntent.mockClear()
        canvas.setLocked(false)
        expect(root.dataset.canvasLocked).toBe('false')
        pressAndMove(contexts.get('a')!.contentRoot, root, 30, 60)
        expect(onIntent.mock.calls.map(([intent]) => intent.kind)).toEqual(['geometry'])
    })

    it('rejects host-driven transforms and deletion while content is locked', () => {
        const {
            canvas,
            root,
            onIntent,
        } = fixture(undefined, { locked: true })
        const onCancel = vi.fn()
        const gesture = canvas.startNodeDrag({
            event: new MouseEvent('mousedown'),
            targets: [{
                nodeId: 'a',
                bounds: canvas.scene.getNodeGeometry('a')!.worldBounds,
            }],
            onChange: vi.fn(),
            onEnd: vi.fn(),
            onCancel,
        })
        expect(gesture).toBeNull()
        expect(onCancel).toHaveBeenCalledExactlyOnceWith('locked')

        canvas.setSelected(['a'])
        root.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Delete',
            bubbles: true,
        }))
        expect(onIntent).not.toHaveBeenCalled()

        canvas.setLocked(false)
        canvas.setSelected(['a'])
        root.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Delete',
            bubbles: true,
        }))
        expect(onIntent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            kind: 'delete',
            nodeIds: ['a'],
        }))
    })

    it('fits the content on request and reports the fitted viewport', () => {
        const {
            canvas,
            onIntent,
        } = fixture()
        expect(canvas.fitToContent()).toBe(true)
        expect(canvas.scene.viewport).toEqual({
            x: 230,
            y: 140,
            zoom: 1,
        })
        expect(onIntent).toHaveBeenLastCalledWith(expect.objectContaining({
            kind: 'viewport',
            viewport: canvas.scene.viewport,
        }))
    })

    it('keeps the content fitted while auto fit is on and leaves the viewport alone once it is off', () => {
        const { canvas } = fixture(undefined, { autoFit: true })
        expect(canvas.scene.viewport.x).toBe(230)

        canvas.setScene({
            ...snapshot([node('a', 300)]),
            revision: '2',
        })
        expect(canvas.scene.viewport.x).toBe(-50)

        canvas.setAutoFit(false)
        canvas.setScene({
            ...snapshot([node('a', 20)]),
            revision: '3',
        })
        expect(canvas.scene.viewport.x).toBe(-50)
    })

    it('passes page scrolling through until a press activates the canvas', () => {
        const {
            canvas,
            root,
        } = fixture(undefined, { scrollCapture: 'on-activate' })
        expect(root.classList.contains('nowheel')).toBe(true)
        expect(root.dataset.canvasScrollCapture).toBe('idle')
        expect(root.querySelector('.canvas-engine-activation-hint')?.textContent).not.toBe('')

        pointer(root, 'pointerdown', 300, 300)
        expect(root.classList.contains('nowheel')).toBe(false)
        expect(root.dataset.canvasScrollCapture).toBe('armed')

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
        expect(root.classList.contains('nowheel')).toBe(true)

        canvas.setScrollCapture('always')
        expect(root.classList.contains('nowheel')).toBe(false)
        expect(root.dataset.canvasScrollCapture).toBeUndefined()
        expect(root.querySelector('.canvas-engine-activation-hint')).toBeNull()
    })

    it('reports a node click but not a drag that starts on the node', () => {
        const onNodeClick = vi.fn()
        const {
            root,
            contexts,
        } = fixture(undefined, {
            locked: true,
            onNodeClick,
        })
        const content = contexts.get('a')!.contentRoot
        pointer(content, 'pointerdown', 30, 30)
        pointer(content, 'pointerup', 32, 31)
        expect(onNodeClick).toHaveBeenCalledExactlyOnceWith('a')

        pressAndMove(content, root, 30, 80)
        expect(onNodeClick).toHaveBeenCalledOnce()
    })

    it('places nodes with a graph layout and reports the arranged positions when the layout is removed', () => {
        const {
            canvas,
            onIntent,
        } = fixture(undefined, {
            scene: linkedScene(),
            layout: {},
        })
        const [a, b] = canvas.scene.scene.nodes
        expect(b.position.x).toBeGreaterThanOrEqual(a.position.x + a.dimensions.width)
        expect(canvas.scene.scene.edges[0].path).toBe('horizontal-bezier')

        canvas.setLayout(false)
        expect(onIntent).toHaveBeenCalledWith(expect.objectContaining({
            kind: 'geometry',
            changes: expect.arrayContaining([
                expect.objectContaining({
                    nodeId: 'b',
                    position: b.position,
                }),
            ]),
        }))
        expect(canvas.layout).toBe(false)
    })

    it('replaces the layout and the scene together', () => {
        const { canvas } = fixture(undefined, {
            scene: linkedScene(),
            layout: {},
        })
        const reversed = linkedScene()
        reversed.edges = [{
            ...reversed.edges[0],
            edgeId: 'b-a',
            source: {
                nodeId: 'b',
                portId: 'right',
            },
            target: {
                nodeId: 'a',
                portId: 'left',
            },
        }]
        // These stages are invalid for the current scene, whose only edge
        // runs from a to b, so they must be applied to the new scene only.
        canvas.setLayout(
            { stages: [{ trees: [{
                rootId: 'b',
                children: { b: ['a'] },
            }] }] },
            reversed,
        )
        const [a, b] = canvas.scene.scene.nodes
        expect(a.position.x).toBeGreaterThanOrEqual(b.position.x + b.dimensions.width)
        expect(canvas.scene.scene.edges.map(edge => edge.edgeId)).toEqual(['b-a'])
    })
})
