// @vitest-environment happy-dom
import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import { flattenSvgPath } from '@lixpi/svg-primitives'
import { ConnectionManager } from './connection-manager.ts'
import {
    type ConnectionEdge,
    type ConnectionManagerConfig,
    type ConnectionNode,
    type ConnectionSettings,
    type ConnectorFloatingEndpointSettings,
} from './connection-types.ts'
import {
    type ConnectorRenderDatum,
} from './connector-renderer.ts'
import {
    getFloatingConnectorSides,
    type CanvasEnginePoint,
    type EdgeConfig,
} from '../../shared/index.ts'

const routing = vi.hoisted(() => ({ fail: null as ((edge: EdgeConfig) => boolean) | null }))

vi.mock('./connector-datum.ts', async importOriginal => {
    const actual = await importOriginal<typeof import('./connector-datum.ts')>()
    const { OrthogonalRoutingError } = await import('../../shared/connectors/paths/index.ts')

    return {
        ...actual,
        computeConnectorDatum: (...args: Parameters<typeof actual.computeConnectorDatum>) => {
            if (routing.fail?.(args[0]))
                throw new OrthogonalRoutingError(args[0].id)

            return actual.computeConnectorDatum(...args)
        },
    }
})

const box = (
    nodeId: string,
    x: number,
    y: number,
    width = 100,
    height = 100,
): ConnectionNode => ({
    nodeId,
    position: {
        x,
        y,
    },
    dimensions: {
        width,
        height,
    },
})
const source = box('a', 100, 100)
const east = box('b', 400, 100)
const south = box('b', 100, 400)
const edge: ConnectionEdge = {
    edgeId: 'ab',
    sourceNodeId: 'a',
    targetNodeId: 'b',
    sourceHandle: 'right',
    targetHandle: 'left',
}
const SOURCE_GAP = 5

const settingsWith = (
    floatingEndpoints?: ConnectorFloatingEndpointSettings,
    lineCurve: ConnectionSettings['lineCurve'] = 'straight',
): ConnectionSettings => ({
    lineCurve,
    useZoomCompensatedScaling: false,
    scaling: {
        strokeWidth: 2,
        markerSize: 12,
        markerOffset: {
            source: SOURCE_GAP,
            target: SOURCE_GAP,
        },
        clickAreaWidth: 12,
        zoomScaling: { minZoom: 0.1 },
    },
    proximityConnectThreshold: 60,
    menuConnectionSnapRadius: 30,
    autoAlign: {
        minSlideHeight: 60,
        edgeMargin: 0.1,
    },
    ...(floatingEndpoints ? { floatingEndpoints } : {}),
    styles: {
        lineDefaultColor: '#000000',
        lineFocusColor: '#ffffff',
    },
})
const perimeter: ConnectorFloatingEndpointSettings = {
    mode: 'perimeter',
    transitionDuration: 240,
}

let time = 0
let reducedMotion = false
const frames = new Map<number, FrameRequestCallback>()
const managers: ConnectionManager[] = []

const setup = (
    settings: ConnectionSettings,
    overrides: Partial<ConnectionManagerConfig<ConnectionNode>> = {},
) => {
    const paneEl = document.createElement('div')
    const viewportEl = document.createElement('div')
    paneEl.append(viewportEl)
    document.body.append(paneEl)
    vi.spyOn(paneEl, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 900, 900))
    const onConnectorGeometry = vi.fn<(edges: ConnectorRenderDatum[]) => void>()
    const onEdgesChange = vi.fn()
    const onError = vi.fn()
    const manager = new ConnectionManager({
        paneEl,
        viewportEl,
        getTransform: () => [0, 0, 1],
        panBy: async () => true,
        onEdgesChange,
        onConnectorGeometry,
        onError,
        markerBodyLengthFraction: 0.7,
        isCentered: () => false,
        settings,
        ...overrides,
    })
    managers.push(manager)
    const latest = (): ConnectorRenderDatum[] => onConnectorGeometry.mock.lastCall?.[0] ?? []
    const show = (
        nodes: ConnectionNode[],
        edges: ConnectionEdge[] = [edge],
    ) => {
        manager.syncNodes(nodes)
        manager.syncEdges(edges)
        manager.render()

        return latest()
    }

    return {
        manager,
        onConnectorGeometry,
        onEdgesChange,
        onError,
        latest,
        show,
    }
}

// Runs queued animation frames after advancing the clock.
const advance = (milliseconds: number) => {
    time += milliseconds

    for (const [id, callback] of Array.from(frames)) {
        frames.delete(id)
        callback(time)
    }
}
const settle = () => {
    for (let step = 0; step < 100; step++) {
        if (!frames.size)
            return

        advance(16)
    }
}

const startOf = (datum: ConnectorRenderDatum | undefined): CanvasEnginePoint => flattenSvgPath(datum!.svgPath)[0]!

const isOutside = (
    point: CanvasEnginePoint,
    node: ConnectionNode,
): boolean => point.x < node.position.x
    || point.x > node.position.x + node.dimensions.width
    || point.y < node.position.y
    || point.y > node.position.y + node.dimensions.height

const expectSane = (data: readonly ConnectorRenderDatum[]) => {
    for (const datum of data)
        expect(datum.svgPath).not.toMatch(/NaN|Infinity/)
}

beforeEach(() => {
    time = 0
    reducedMotion = false
    routing.fail = null
    let id = 0
    vi.spyOn(window.performance, 'now').mockImplementation(() => time)
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
        frames.set(++id, callback)

        return id
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(frame => void frames.delete(frame))
    vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
        matches: query.includes('reduce') && reducedMotion,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
    }) as MediaQueryList)
})

afterEach(() => {
    for (const manager of managers.splice(0)) manager.destroy()

    document.body.replaceChildren()
    frames.clear()
    vi.restoreAllMocks()
})

// =============================================================================
// DEFAULT BEHAVIOR
// =============================================================================

const ported = [
    {
        ...source,
        ports: [{
            id: 'out',
            role: 'output' as const,
            direction: 'right' as const,
            anchor: {
                x: 100,
                y: 25,
            },
        }],
    },
    {
        ...east,
        ports: [{
            id: 'in',
            role: 'input' as const,
            direction: 'left' as const,
            anchor: {
                x: 0,
                y: 75,
            },
        }],
    },
]
const portedEdges: ConnectionEdge[] = [
    {
        ...edge,
        sourceHandle: 'out',
        targetHandle: 'in',
    },
    {
        ...edge,
        edgeId: 'routed',
        sourceHandle: 'out',
        targetHandle: 'in',
        pathType: 'orthogonal',
        bendPoints: [
            {
                x: 300,
                y: 125,
            },
            {
                x: 300,
                y: 175,
            },
        ],
    },
]

describe('ConnectionManager floating endpoints off', () => {
    const edges = portedEdges

    it('draws stored ports, content anchors and bend points exactly as before', () => {
        const sourceAnchorT = (candidate: ConnectionEdge) => candidate.edgeId === 'ab' ? 0.4 : null
        const baseline = setup(settingsWith(), { sourceAnchorT }).show(ported, edges)
        const explicitOff = setup(settingsWith({ mode: 'off' }), { sourceAnchorT }).show(ported, edges)
        const edgeOff = setup(settingsWith(perimeter), { sourceAnchorT }).show(
            ported,
            edges.map(candidate => ({
                ...candidate,
                floatingEndpoints: 'off' as const,
            })),
        )

        expect(startOf(baseline[0])).toEqual({
            x: 200 + SOURCE_GAP,
            y: 140,
        })
        expect(baseline).toHaveLength(2)
        expect(explicitOff).toEqual(baseline)
        expect(edgeOff).toEqual(baseline)
        expect(frames.size).toBe(0)
    })

    it('does not animate when nodes move', () => {
        const {
            show,
        } = setup(settingsWith())
        show([source, east])
        const moved = show([source, south])

        expect(frames.size).toBe(0)
        expect(startOf(moved[0])).toEqual({
            x: 200 + SOURCE_GAP,
            y: 150,
        })
    })
})

// =============================================================================
// SIDE SELECTION AROUND A NODE
// =============================================================================

describe('ConnectionManager floating endpoint placement', () => {
    const center = box('a', 300, 300)
    const around = [
        ['east', 650, 300],
        ['south-east', 600, 650],
        ['south', 300, 650],
        ['south-west', -50, 600],
        ['west', -50, 300],
        ['north-west', 0, -50],
        ['north', 300, -50],
        ['north-east', 650, -50],
    ] as const

    const expectOnSide = (
        point: CanvasEnginePoint,
        side: string,
        node: ConnectionNode,
        centered: boolean,
    ) => {
        const {
            x,
            y,
        } = node.position
        const {
            width,
            height,
        } = node.dimensions
        const vertical = ['left', 'right'].includes(side)
        const along = vertical ? point.y : point.x
        const start = vertical ? y : x
        const length = vertical ? height : width

        if (side === 'right')
            expect(point.x).toBe(x + width + SOURCE_GAP)

        if (side === 'left')
            expect(point.x).toBe(x - SOURCE_GAP)

        if (side === 'bottom')
            expect(point.y).toBe(y + height + SOURCE_GAP)

        if (side === 'top')
            expect(point.y).toBe(y - SOURCE_GAP)

        if (centered)
            expect(along).toBeCloseTo(start + length / 2)
        else {
            expect(along).toBeGreaterThanOrEqual(start + length * 0.1 - 1e-9)
            expect(along).toBeLessThanOrEqual(start + length * 0.9 + 1e-9)
        }
    }

    it.each(around)('slides along the side facing a node to the %s', (_name, x, y) => {
        const target = box('b', x, y)
        const {
            show,
            onError,
        } = setup(settingsWith(perimeter))
        const drawn = show([center, target])
        const sides = getFloatingConnectorSides(
            {
                ...center.position,
                ...center.dimensions,
            },
            {
                ...target.position,
                ...target.dimensions,
            },
        )

        expectOnSide(
            startOf(drawn[0]),
            sides.source,
            center,
            false,
        )
        expect(drawn[0]!.arrowEnd).not.toBeNull()
        expect(onError).not.toHaveBeenCalled()
    })

    it.each(around)('attaches to the center of the side facing a node to the %s', (_name, x, y) => {
        const target = box('b', x, y)
        const drawn = setup(settingsWith({ mode: 'side-center' })).show([center, target])
        const sides = getFloatingConnectorSides(
            {
                ...center.position,
                ...center.dimensions,
            },
            {
                ...target.position,
                ...target.dimensions,
            },
        )

        expectOnSide(
            startOf(drawn[0]),
            sides.source,
            center,
            true,
        )
    })

    it.each(around)('routes orthogonal connectors to a node to the %s', (_name, x, y) => {
        const {
            show,
            onError,
        } = setup(settingsWith(perimeter, 'orthogonal'))
        const drawn = show([center, box('b', x, y)])

        expect(drawn).toHaveLength(1)
        expectSane(drawn)
        expect(onError).not.toHaveBeenCalled()
    })

    it('floats only the edges that opt in when the canvas default is off', () => {
        const drawn = setup(settingsWith()).show(
            [source, south],
            [
                edge,
                {
                    ...edge,
                    edgeId: 'floating',
                    floatingEndpoints: 'side-center',
                },
            ],
        )

        expect(startOf(drawn[0])).toEqual({
            x: 200 + SOURCE_GAP,
            y: 150,
        })
        expect(startOf(drawn[1])).toEqual({
            x: 150,
            y: 200 + SOURCE_GAP,
        })
    })

    it('keeps port identity in a committed proximity connection drawn as floating', () => {
        const {
            manager,
            latest,
            onEdgesChange,
        } = setup(settingsWith(perimeter), { canConnectProximity: () => true })
        manager.syncNodes([source, east])
        manager.syncEdges([])
        manager.checkProximity(
            'a',
            {
                x: 250,
                y: 100,
            },
            {
                width: 100,
                height: 100,
            },
        )
        manager.render()

        expect(latest()[0]?.id).toBe('__canvas-proximity-edge')
        expect(startOf(latest()[0]).x).toBe(200 + SOURCE_GAP)
        manager.commitProximityConnection()
        expect(onEdgesChange).toHaveBeenCalledWith([expect.objectContaining({
            sourceHandle: 'right',
            targetHandle: 'left',
            sourceT: 0.5,
            targetT: 0.5,
        })])
    })
})

// =============================================================================
// MOTION
// =============================================================================

describe('ConnectionManager floating endpoint motion', () => {
    it('moves a changed side around the node outline and settles on the planned geometry', () => {
        const {
            manager,
            show,
            onConnectorGeometry,
        } = setup(settingsWith(perimeter))
        expect(startOf(show([source, east])[0]).x).toBe(200 + SOURCE_GAP)
        expect(frames.size).toBe(0)

        show([source, south])
        expect(frames.size).toBe(1)
        onConnectorGeometry.mockClear()
        settle()

        const drawn = onConnectorGeometry.mock.calls.map(([data]) => data[0]!)
        expect(drawn.length).toBeGreaterThan(2)

        for (const datum of drawn) {
            expectSane([datum])
            expect(isOutside(startOf(datum), source)).toBe(true)
        }

        const fresh = setup(settingsWith(perimeter))
        const expected = fresh.show([source, south])
        expect(onConnectorGeometry.mock.lastCall![0]).toEqual(expected)
        expect(manager.getEdgeMidpointRect('ab')).toEqual(fresh.manager.getEdgeMidpointRect('ab'))
        expect(frames.size).toBe(0)
    })

    it('retargets rapid moves around every side without jumps or invalid geometry', () => {
        const {
            show,
            latest,
            onError,
        } = setup(settingsWith(perimeter, 'orthogonal'))
        const center = box('a', 300, 300)
        const path = [
            [650, 300],
            [600, 650],
            [300, 650],
            [-50, 600],
            [-50, 300],
            [0, -50],
            [300, -50],
            [650, -50],
            [650, 300],
        ] as const
        show([center, box('b', ...path[0])])

        for (const [x, y] of path) {
            show([center, box('b', x, y)])
            advance(24)
            expectSane(latest())
            expect(latest()).toHaveLength(1)
            expect(isOutside(startOf(latest()[0]), center)).toBe(true)
        }

        settle()
        const expected = setup(settingsWith(perimeter, 'orthogonal')).show([center, box('b', ...path[0])])
        expect(latest()).toEqual(expected)
        expect(onError).not.toHaveBeenCalled()
    })

    it('redraws a moving connector at a new zoom from the same animated anchors', () => {
        let zoom = 1
        const {
            manager,
            show,
            latest,
        } = setup(
            {
                ...settingsWith(perimeter),
                useZoomCompensatedScaling: true,
            },
            { getTransform: () => [0, 0, zoom] },
        )
        show([source, east])
        show([source, south])
        advance(32)
        const moving = startOf(latest()[0])

        zoom = 0.5
        expect(manager.recomputeConnectorGeometry(zoom)).toBe(true)
        const zoomed = startOf(latest()[0])

        expect(isOutside(zoomed, source)).toBe(true)
        expect(Math.hypot(zoomed.x - moving.x, zoomed.y - moving.y)).toBeLessThan(40)
        settle()
        expect(frames.size).toBe(0)
    })

    it('keeps the last valid route while an in-between pose cannot be routed', () => {
        const {
            show,
            latest,
            onError,
        } = setup(settingsWith(perimeter, 'orthogonal'))
        show([source, east])
        let rejected = 0
        routing.fail = config => {
            const fails = config.id === 'ab' && config.source.t !== 0.5

            if (fails)
                rejected++

            return fails
        }
        show([source, south])
        expect(frames.size).toBe(1)

        for (let step = 0; step < 30; step++) {
            if (!frames.size)
                break

            advance(8)
            expect(latest().map(datum => datum.id)).toEqual(['ab'])
        }

        settle()
        expect(rejected).toBeGreaterThan(0)
        expect(onError).not.toHaveBeenCalled()
        expect(startOf(latest()[0])).toEqual({
            x: 150,
            y: 200 + SOURCE_GAP,
        })

        routing.fail = () => true
        show([source, south])
        expect(onError).toHaveBeenCalledTimes(1)
        expect(latest().map(datum => datum.id)).toEqual(['ab'])
    })

    // The planned anchors for `moved` are the bottom side at t 0.6, where the
    // overlap of the two nodes is centered.
    const moved = box('b', 120, 420)
    const failsUnlessSourceAt = (t: number) => (config: EdgeConfig): boolean => {
        if (config.id !== 'ab')
            return false

        const planned = config.source.position === 'bottom'
            && Math.abs((config.source.t ?? 0.5) - t) < 1e-9
            && !config.source.normal

        return !planned
    }
    const failsUnlessPlanned = failsUnlessSourceAt(0.6)

    it('ends the motion at its planned anchors when nodes moved and an in-between pose cannot be routed', () => {
        const {
            show,
            latest,
            onError,
        } = setup(settingsWith(perimeter, 'orthogonal'))
        show([source, east])
        show([source, south])
        advance(60)
        const before = latest()[0]
        routing.fail = failsUnlessPlanned
        const drawn = show([source, moved])

        // The old route was validated against other node positions, so it is
        // not reused; the planned route is validated against the new ones.
        expect(drawn[0]).not.toEqual(before)
        expect(drawn).toEqual(setup(settingsWith(perimeter, 'orthogonal')).show([source, moved]))
        settle()
        expect(frames.size).toBe(0)
        expect(onError).not.toHaveBeenCalled()
    })

    it('reports a blocked planned route, keeps the edge visible, and retries when it can route', () => {
        const {
            show,
            latest,
            onError,
        } = setup(settingsWith(perimeter, 'orthogonal'))
        show([source, east])
        show([source, south])
        advance(60)
        routing.fail = config => config.id === 'ab'
        show([source, moved])

        expect(latest().map(datum => datum.id)).toEqual(['ab'])
        expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ edgeId: 'ab' }))
        settle()

        routing.fail = null
        expect(show([source, moved])).toEqual(setup(settingsWith(perimeter, 'orthogonal')).show([source, moved]))
    })

    it('does not reuse a route drawn at another zoom', () => {
        let zoom = 1
        const settings = {
            ...settingsWith(perimeter, 'orthogonal'),
            useZoomCompensatedScaling: true,
        }
        const {
            manager,
            show,
            latest,
            onError,
        } = setup(settings, { getTransform: () => [0, 0, zoom] })
        show([source, east])
        show([source, south])
        advance(32)
        const before = latest()[0]
        routing.fail = failsUnlessSourceAt(0.5)
        zoom = 0.5
        expect(manager.recomputeConnectorGeometry(zoom)).toBe(true)

        const zoomed = latest()[0]
        expect(zoomed).not.toEqual(before)
        expect(startOf(zoomed).x).toBeCloseTo(150)
        expect(startOf(zoomed).y).toBeGreaterThan(200)
        expect(onError).not.toHaveBeenCalled()
        settle()
        expect(frames.size).toBe(0)
    })

    it('moves immediately when the user prefers reduced motion', () => {
        reducedMotion = true
        const {
            show,
        } = setup(settingsWith(perimeter))
        show([source, east])
        const moved = show([source, south])

        expect(frames.size).toBe(0)
        expect(moved).toEqual(setup(settingsWith(perimeter)).show([source, south]))
    })
})

// =============================================================================
// CLEANUP
// =============================================================================

describe('ConnectionManager floating endpoint cleanup', () => {
    const startFlight = () => {
        const fixture = setup(settingsWith(perimeter))
        fixture.show([source, east])
        fixture.show([source, south])
        expect(frames.size).toBe(1)

        return fixture
    }

    it('stops animating a removed edge', () => {
        const {
            show,
        } = startFlight()
        show([source, south], [])

        expect(frames.size).toBe(0)
    })

    it('places edges directly after a reset for a new scene', () => {
        const {
            manager,
            show,
        } = startFlight()
        manager.resetEndpointMotion()
        expect(frames.size).toBe(0)

        show([source, east])
        expect(frames.size).toBe(0)
    })

    it('cancels pending frames on destroy', () => {
        const {
            manager,
            onConnectorGeometry,
        } = startFlight()
        manager.destroy()
        onConnectorGeometry.mockClear()
        advance(16)

        expect(frames.size).toBe(0)
        expect(onConnectorGeometry).not.toHaveBeenCalled()
    })

    it('forgets an edge after it returns to its stored ports', () => {
        const {
            manager,
            show,
        } = startFlight()
        manager.updateSettings(settingsWith({ mode: 'off' }))
        settle()

        const baseline = setup(settingsWith()).show([source, south])
        expect(show([source, south])).toEqual(baseline)
        show([source, east])
        expect(frames.size).toBe(0)
    })
})

// =============================================================================
// MODE TRANSITIONS
// =============================================================================

const endsOf = (datum: ConnectorRenderDatum | undefined) => {
    const points = flattenSvgPath(datum!.svgPath)

    return {
        start: points[0]!,
        end: points.at(-1)!,
    }
}
const distance = (
    a: CanvasEnginePoint,
    b: CanvasEnginePoint,
): number => Math.hypot(a.x - b.x, a.y - b.y)

// Runs the queued frames one at a time and returns every drawing.
const collectFrames = (
    latest: () => ConnectorRenderDatum[],
    step = 8,
): ConnectorRenderDatum[][] => {
    const drawn = [latest()]

    for (let frame = 0; frame < 400; frame++) {
        if (!frames.size)
            break

        advance(step)
        drawn.push(latest())
    }

    return drawn
}

const expectContinuous = (
    drawn: readonly ConnectorRenderDatum[][],
    limit: number,
) => {
    for (let index = 1; index < drawn.length; index++) {
        const previous = endsOf(drawn[index - 1]![0])
        const current = endsOf(drawn[index]![0])

        expect(distance(previous.start, current.start)).toBeLessThan(limit)
        expect(distance(previous.end, current.end)).toBeLessThan(limit)
    }
}

describe('ConnectionManager floating mode transitions', () => {
    const diagonal = box('b', 400, 300)

    it('moves from the drawn ports to the floating sides when floating turns on', () => {
        const {
            manager,
            show,
            latest,
            onError,
        } = setup(settingsWith())
        const fixed = endsOf(show([source, south])[0])
        manager.updateSettings(settingsWith(perimeter))

        expect(frames.size).toBe(1)
        const first = endsOf(latest()[0])
        expect(first.start.x).toBeCloseTo(fixed.start.x)
        expect(first.start.y).toBeCloseTo(fixed.start.y)
        expect(first.end.x).toBeCloseTo(fixed.end.x)
        expect(first.end.y).toBeCloseTo(fixed.end.y)

        // Passing the corner without a turn would move the arrow end by
        // about 19 units at once.
        const drawn = collectFrames(latest, 2)
        expect(drawn.length).toBeGreaterThan(20)
        expectContinuous(drawn, 10)

        for (const data of drawn) {
            expectSane(data)
            expect(isOutside(endsOf(data[0]).start, source)).toBe(true)
        }

        expect(latest()).toEqual(setup(settingsWith(perimeter)).show([source, south]))
        expect(onError).not.toHaveBeenCalled()
    })

    it('returns to named ports, port offsets and bend points when floating turns off', () => {
        const {
            manager,
            show,
            latest,
            onError,
        } = setup(settingsWith(perimeter))
        show(ported, portedEdges)
        manager.updateSettings(settingsWith())

        expect(frames.size).toBe(1)
        const drawn = collectFrames(latest)
        expect(drawn.length).toBeGreaterThan(5)

        for (const data of drawn) {
            expect(data.map(datum => datum.id)).toEqual(['ab', 'routed'])
            expectSane(data)
        }

        const baseline = setup(settingsWith()).show(ported, portedEdges)
        expect(latest()).toEqual(baseline)
        expect(show(ported, portedEdges)).toEqual(baseline)
        expect(frames.size).toBe(0)
        expect(onError).not.toHaveBeenCalled()
    })

    it('moves between floating modes', () => {
        const {
            manager,
            show,
            latest,
        } = setup(settingsWith(perimeter))
        show([source, diagonal])
        manager.updateSettings(settingsWith({
            ...perimeter,
            mode: 'side-center',
        }))

        expect(frames.size).toBe(1)
        expectContinuous(collectFrames(latest, 2), 10)
        expect(latest()).toEqual(setup(settingsWith({ mode: 'side-center' })).show([source, diagonal]))
    })

    it('moves when an edge override changes', () => {
        const {
            show,
            latest,
        } = setup(settingsWith())
        const centered = {
            ...edge,
            floatingEndpoints: 'side-center' as const,
        }
        show([source, south])
        show([source, south], [centered])

        expect(frames.size).toBe(1)
        expectContinuous(collectFrames(latest, 2), 10)
        expect(latest()).toEqual(setup(settingsWith()).show([source, south], [centered]))

        show([source, south], [edge])
        expect(frames.size).toBe(1)
        expectContinuous(collectFrames(latest, 2), 10)
        expect(latest()).toEqual(setup(settingsWith()).show([source, south]))
    })

    it('reverses from the current position when floating turns off mid-flight', () => {
        const {
            manager,
            show,
            latest,
        } = setup(settingsWith())
        show([source, south])
        manager.updateSettings(settingsWith(perimeter))
        advance(80)
        const midway = endsOf(latest()[0])
        manager.updateSettings(settingsWith())
        const reversed = endsOf(latest()[0])

        expect(distance(midway.start, reversed.start)).toBeLessThan(1e-6)
        expect(distance(midway.end, reversed.end)).toBeLessThan(1e-6)
        expectContinuous(collectFrames(latest, 2), 10)
        expect(latest()).toEqual(setup(settingsWith()).show([source, south]))
    })

    it('keeps a transition running through unrelated renders and settings updates', () => {
        const {
            manager,
            show,
            latest,
        } = setup(settingsWith())
        show([source, south])
        manager.updateSettings(settingsWith(perimeter))
        advance(60)
        const flying = latest()

        manager.render()
        expect(latest()).toEqual(flying)
        manager.updateSettings(settingsWith(perimeter))
        expect(latest()).toEqual(flying)
        expect(frames.size).toBe(1)
    })

    it.each([
        ['reduced motion', true, 240],
        ['a zero duration', false, 0],
    ] as const)('switches immediately with %s', (_name, reduced, transitionDuration) => {
        reducedMotion = reduced
        const on = settingsWith({
            mode: 'perimeter',
            transitionDuration,
        })
        const off = settingsWith({
            mode: 'off',
            transitionDuration,
        })
        const {
            manager,
            show,
            latest,
        } = setup(off)
        show([source, south])
        manager.updateSettings(on)

        expect(frames.size).toBe(0)
        expect(latest()).toEqual(setup(on).show([source, south]))

        manager.updateSettings(off)
        expect(frames.size).toBe(0)
        expect(latest()).toEqual(setup(off).show([source, south]))
    })

    it('places edges directly when floating turns on after a scene reset', () => {
        const {
            manager,
            show,
            latest,
        } = setup(settingsWith())
        show([source, south])
        manager.resetEndpointMotion()
        manager.updateSettings(settingsWith(perimeter))

        expect(frames.size).toBe(0)
        expect(latest()).toEqual(setup(settingsWith(perimeter)).show([source, south]))
    })
})

// =============================================================================
// CORNERS
// =============================================================================

describe('ConnectionManager floating endpoints at corners', () => {
    const wideGap = (lineCurve: ConnectionSettings['lineCurve']): ConnectionSettings => {
        const settings = settingsWith(perimeter, lineCurve)

        return {
            ...settings,
            scaling: {
                ...settings.scaling,
                markerOffset: {
                    source: 30,
                    target: 30,
                },
            },
        }
    }
    const angleBetween = (
        a: number,
        b: number,
    ): number => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)))

    it('turns bezier ends and arrowheads around a corner without jumping', () => {
        const {
            show,
            latest,
            onError,
        } = setup(wideGap('bezier'))
        show([source, east])
        show([source, south])
        // Passing the corner without a turn would move the end by 30 * sqrt(2).
        const drawn = collectFrames(latest, 1)

        expect(drawn.length).toBeGreaterThan(100)
        expectContinuous(drawn, 8)

        for (let index = 1; index < drawn.length; index++)
            expect(angleBetween(drawn[index - 1]![0]!.arrowEnd!.angle, drawn[index]![0]!.arrowEnd!.angle)).toBeLessThan(0.3)

        expect(latest()).toEqual(setup(wideGap('bezier')).show([source, south]))
        expect(onError).not.toHaveBeenCalled()
    })

    it('keeps orthogonal ends continuous and every frame clear of other nodes', () => {
        const obstacle = box('c', 330, 280, 60, 60)
        const isInside = (
            point: CanvasEnginePoint,
            node: ConnectionNode,
        ): boolean => point.x > node.position.x + 1e-6
            && point.x < node.position.x + node.dimensions.width - 1e-6
            && point.y > node.position.y + 1e-6
            && point.y < node.position.y + node.dimensions.height - 1e-6
        const {
            show,
            latest,
            onError,
        } = setup(wideGap('orthogonal'))
        show([source, east, obstacle])
        show([source, south, obstacle])
        const drawn = collectFrames(latest, 1)

        expect(drawn.length).toBeGreaterThan(100)
        expectContinuous(drawn, 8)

        for (const data of drawn) {
            const points = flattenSvgPath(data[0]!.svgPath)

            for (let index = 1; index < points.length; index++)
                for (let sample = 0; sample <= 10; sample++) {
                    const point = {
                        x: points[index - 1]!.x + (points[index]!.x - points[index - 1]!.x) * sample / 10,
                        y: points[index - 1]!.y + (points[index]!.y - points[index - 1]!.y) * sample / 10,
                    }

                    expect(isInside(point, obstacle)).toBe(false)
                    expect(isInside(point, source)).toBe(false)
                    expect(isInside(point, south)).toBe(false)
                }
        }

        expect(onError).not.toHaveBeenCalled()
    })
})

// =============================================================================
// ZOOM REGRESSION
// =============================================================================

describe('ConnectionManager floating endpoints across zoom', () => {
    it('keeps closely spaced floating orthogonal connectors visible at every zoom', () => {
        let zoom = 1
        const nodes = [
            box('title', 300, 50, 400, 80),
            box('input', 50, 200, 220, 100),
            box('analysis', 340, 200, 220, 100),
        ]
        const edges: ConnectionEdge[] = [
            ['title', 'input'],
            ['title', 'analysis'],
            ['input', 'analysis'],
        ].map(([from, to]) => ({
            edgeId: `${from}-${to}`,
            sourceNodeId: from!,
            targetNodeId: to!,
            sourceHandle: 'right',
            targetHandle: 'left',
            pathType: 'orthogonal' as const,
        }))
        const settings = settingsWith(perimeter, 'orthogonal')
        const {
            manager,
            show,
            latest,
            onError,
        } = setup(
            {
                ...settings,
                useZoomCompensatedScaling: true,
                scaling: {
                    ...settings.scaling,
                    strokeWidth: 3,
                    markerSize: 23,
                    markerOffset: {
                        source: 15,
                        target: 15,
                    },
                    zoomScaling: { minZoom: 0.4 },
                },
            },
            { getTransform: () => [0, 0, zoom] },
        )
        show(nodes, edges)

        for (let percent = 10; percent <= 400; percent += 5) {
            zoom = percent / 100
            expect(manager.recomputeConnectorGeometry(zoom)).toBe(true)
            expect(latest(), `zoom ${percent}%`).toHaveLength(3)
            expectSane(latest())
            expect(latest().every(datum => datum.arrowEnd !== null)).toBe(true)
            manager.render()
            expect(latest(), `render at zoom ${percent}%`).toHaveLength(3)
        }

        expect(onError).not.toHaveBeenCalled()
        expect(frames.size).toBe(0)
    })
})
