import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    DEFAULT_CONNECTOR_FLOATING_ENDPOINT_SETTINGS,
    planFloatingConnectorEdges,
    resolveConnectorFloatingEndpointSettings,
} from './floating-edge-plan.ts'
import {
    type ConnectionEdge,
    type ConnectorFloatingEndpointSettings,
} from './connection-types.ts'
import {
    type CanvasEngineRect,
    type ConnectorFloatingEndpointMode,
} from '../../shared/index.ts'

const rects = new Map<string, CanvasEngineRect>([
    ['a', {
        x: 0,
        y: 0,
        width: 100,
        height: 100,
    }],
    ['b', {
        x: 0,
        y: 300,
        width: 100,
        height: 100,
    }],
    ['surface', {
        x: 400,
        y: 0,
        width: 20,
        height: 20,
    }],
])
const edge = (
    edgeId: string,
    floatingEndpoints?: ConnectorFloatingEndpointMode,
): ConnectionEdge => ({
    edgeId,
    sourceNodeId: 'a',
    targetNodeId: 'b',
    sourceHandle: 'out',
    targetHandle: 'in',
    ...(floatingEndpoints ? { floatingEndpoints } : {}),
})
const plan = (
    edges: ConnectionEdge[],
    settings?: ConnectorFloatingEndpointSettings,
    overrides: Partial<Parameters<typeof planFloatingConnectorEdges>[1]> = {},
) => planFloatingConnectorEdges(
    edges,
    {
        settings: resolveConnectorFloatingEndpointSettings(settings),
        renderedSourceNodeId: candidate => candidate.sourceNodeId,
        bounds: nodeId => rects.get(nodeId),
        previousSides: () => null,
        ...overrides,
    },
)

describe('resolveConnectorFloatingEndpointSettings', () => {
    it('keeps floating off when the canvas does not configure it', () => {
        expect(resolveConnectorFloatingEndpointSettings(undefined)).toEqual(DEFAULT_CONNECTOR_FLOATING_ENDPOINT_SETTINGS)
        expect(DEFAULT_CONNECTOR_FLOATING_ENDPOINT_SETTINGS.mode).toBe('off')
    })

    it('falls back to defaults for unknown modes and invalid numbers', () => {
        expect(resolveConnectorFloatingEndpointSettings({
            mode: 'sideways' as ConnectorFloatingEndpointMode,
            sideHysteresis: Number.NaN,
            transitionDuration: Number.POSITIVE_INFINITY,
        })).toEqual(DEFAULT_CONNECTOR_FLOATING_ENDPOINT_SETTINGS)
        expect(resolveConnectorFloatingEndpointSettings({
            mode: 'perimeter',
            sideHysteresis: -5,
            transitionDuration: 90,
        })).toEqual({
            mode: 'perimeter',
            sideHysteresis: 0,
            transitionDuration: 90,
        })
    })
})

describe('planFloatingConnectorEdges', () => {
    it('plans nothing by default, including for edges without an override', () => {
        expect(plan([edge('plain')]).size).toBe(0)
        expect(plan([edge('plain')], { mode: 'off' }).size).toBe(0)
    })

    it('applies the canvas default and lets each edge override it', () => {
        const edges = [
            edge('inherits'),
            edge('fixed', 'off'),
            edge('centered', 'side-center'),
        ]
        const planned = plan(edges, { mode: 'perimeter' })

        expect(planned.get('inherits')).toMatchObject({
            mode: 'perimeter',
            sides: {
                source: 'bottom',
                target: 'top',
            },
        })
        expect(planned.has('fixed')).toBe(false)
        expect(planned.get('centered')?.mode).toBe('side-center')
        expect(plan([edge('opt-in', 'perimeter')]).get('opt-in')?.mode).toBe('perimeter')
    })

    it('treats an unknown edge mode as inheriting the canvas mode', () => {
        const unknown = edge('unknown', 'diagonal' as ConnectorFloatingEndpointMode)

        expect(plan([unknown]).size).toBe(0)
        expect(plan([unknown], { mode: 'side-center' }).get('unknown')?.mode).toBe('side-center')
    })

    it('uses the rendered source surface and skips edges without geometry', () => {
        const planned = plan(
            [
                edge('surface'),
                {
                    ...edge('missing'),
                    targetNodeId: 'gone',
                },
            ],
            { mode: 'perimeter' },
            { renderedSourceNodeId: candidate => candidate.edgeId === 'surface' ? 'surface' : candidate.sourceNodeId },
        )

        expect(planned.get('surface')).toMatchObject({
            sourceNodeId: 'surface',
            sides: {
                source: 'left',
                target: 'right',
            },
            bounds: {
                source: rects.get('surface'),
                target: rects.get('b'),
            },
        })
        expect(planned.has('missing')).toBe(false)
    })

    it('passes the remembered sides and configured hysteresis to side selection', () => {
        const previousSides = vi.fn(() => ({
            source: 'right' as const,
            target: 'left' as const,
        }))
        const nearDiagonal = new Map(rects)
        nearDiagonal.set('b', {
            x: 200,
            y: 210,
            width: 100,
            height: 100,
        })
        const options = {
            previousSides,
            bounds: (nodeId: string) => nearDiagonal.get(nodeId),
        }

        expect(plan([edge('sticky')], {
            mode: 'perimeter',
            sideHysteresis: 24,
        }, options).get('sticky')?.sides.source).toBe('right')
        expect(previousSides).toHaveBeenCalledWith('sticky')
        expect(plan([edge('sticky')], {
            mode: 'perimeter',
            sideHysteresis: 0,
        }, options).get('sticky')?.sides.source).toBe('bottom')
    })
})
