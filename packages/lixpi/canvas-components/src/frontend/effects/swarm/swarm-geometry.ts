import {
    type CanvasEnginePoint,
} from '@lixpi/canvas-engine/shared'
import {
    type MeshData,
} from '@lixpi/canvas-engine/frontend/rendering'
import {
    Easing,
    easePupOut,
} from '@lixpi/ui-primitives/animation'

export type SwarmAgent = {
    icon: string
    color: string
    ink?: string
    iconOpacity?: number
    fan: CanvasEnginePoint
    expanded: CanvasEnginePoint
    enter: number
}

export type SwarmHandoff = {
    at: number
    leader: number
    reverseArc?: boolean
    positions?: readonly CanvasEnginePoint[]
}

export type SwarmSequence = {
    previewMotion?: boolean
    agents: readonly SwarmAgent[]
    handoffs: readonly SwarmHandoff[]
}

const clamp = (value: number) => Math.min(
    1,
    Math.max(0, value),
)
const ease = (value: number) => {
    const t = clamp(value)

    return t * t * (3 - 2 * t)
}

const interpolatePoint = (
    a: CanvasEnginePoint,
    b: CanvasEnginePoint,
    t: number,
): CanvasEnginePoint => ({
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
})

// Both the texture painter and the link geometry use these pixel dimensions.
// The quad scale converts a texture width to multiples of the node radius.
export const haloRing = {
    size: 480,
    scale: 10,
    radius: 68,
    stroke: 1.55,
}
export const leaderRing = {
    size: 512,
    scale: 4.16,
    radius: 218,
    stroke: 1.5,
}

const outerEdge = (ring: typeof haloRing) => ((ring.radius + ring.stroke / 2) * ring.scale) / ring.size
const haloEdge = outerEdge(haloRing)
const orbitEdge = outerEdge(leaderRing)

const foldDuration = 0.78
const foldTime = (sequence: SwarmSequence) => (sequence.handoffs.at(-1)?.at ?? 3.3) + 0.88
export const swarmDuration = (sequence: SwarmSequence) => foldTime(sequence) + foldDuration

// Vary the pace within a lap and shift the fastest point from lap to lap.
export const orbitAngle = (seconds: number) => {
    const turn = 2 * Math.PI
    const laps = seconds / 3.9
    const whole = Math.floor(laps)
    const phase = Easing.travelingOutlineTransition(laps - whole)

    return 2.9 + (whole + phase) * turn + 0.22 * Math.sin(2.37 * seconds)
}

// Only the ring sweeps an arc. Each icon follows its own direct path.
const handoffPoint = (
    from: CanvasEnginePoint,
    to: CanvasEnginePoint,
    travel: number,
    reverseArc = false,
): CanvasEnginePoint => {
    const arc = (reverseArc ? -0.62 : 0.62) * travel * (1 - travel)

    return {
        x: from.x + (to.x - from.x) * travel + (to.y - from.y) * arc,
        y: from.y + (to.y - from.y) * travel - (to.x - from.x) * arc,
    }
}

export const swarmFrame = (
    sequence: SwarmSequence,
    seconds: number,
) => {
    const {
        agents,
        handoffs,
    } = sequence
    const foldAt = foldTime(sequence)
    const t = Math.min(seconds, foldAt + foldDuration)
    const spread = ease((t - 2.28) / 0.86) * (1 - ease((t - foldAt) / foldDuration))
    const next = handoffs.findIndex(step => step.at > t)
    const step = (next < 0 ? handoffs.length : next) - 1
    const leader = handoffs[step]?.leader ?? 0
    const previous = handoffs[step - 1]?.leader ?? 0
    const handoffAge = t - (handoffs[step]?.at ?? 0)
    const travel = step < 0 ? 1 : Easing.shiftingGradientTransition(
        clamp(handoffAge / 0.38),
    )
    const start = handoffs[step - 1]?.positions
    const finish = handoffs[step]?.positions
    const emphasis = step < 0 ? 1 : easePupOut(handoffAge / 0.48)
    const nodes = agents.map((agent, index) => {
        // The outgoing leader yields first. The incoming icon meets the
        // ring, then its neighbors settle into the space it opened up.
        const delay = index === previous
            ? 0
            : index === leader
                ? 0.05
                : 0.12
        const shift = Easing.shiftingGradientTransition(
            clamp((handoffAge - delay) / (index === leader ? 0.43 : 0.6)),
        )
        const expanded = interpolatePoint(
            start?.[index] ?? agent.expanded,
            finish?.[index] ?? agent.expanded,
            shift,
        )
        const point = interpolatePoint(
            agent.fan,
            expanded,
            spread,
        )
        const age = t - agent.enter
        const progress = clamp(age / 0.24)
        const appearance = progress === 0 ? 0 : 1 + 2.45 * (progress - 1) ** 3 + 1.45 * (progress - 1) ** 2
        const radius = index === 0 ? 56 : 40
        const weight = (index === previous ? 1 - emphasis : 0) + (index === leader ? emphasis : 0)
        const expandedRadius = 38 + 10 * weight

        return {
            ...point,
            opacity: ease(age / 0.16),
            age,
            radius: (radius + (expandedRadius - radius) * spread) * appearance,
        }
    })

    const orbit = handoffPoint(
        nodes[previous],
        nodes[leader],
        travel,
        handoffs[step]?.reverseArc,
    )
    const radius = nodes[previous].radius + (nodes[leader].radius - nodes[previous].radius) * travel
    const orbitRadius = orbitEdge * radius

    return {
        nodes,
        leader,
        orbit,
        radius,
        ringOpacity: ease((t - 0.13) / 0.28),
        links: nodes.map((node, index) => {
            // The ring is the hub even in flight. Its spoke to the arriving
            // icon shortens as the spoke to the departing icon opens.
            const distance = Math.hypot(node.x - orbit.x, node.y - orbit.y)
            const haloRadius = node.radius * haloEdge
            const gap = distance - orbitRadius - haloRadius
            const elapsed = node.age + 0.065

            return {
                opacity: ease(gap / 12) * ease(elapsed / 0.1),
                progress: ease(elapsed / 0.31),
                from: connectionPort(
                    orbit,
                    node,
                    orbitRadius,
                ),
                to: connectionPort(
                    node,
                    orbit,
                    haloRadius,
                ),
            }
        }),
    }
}

// Both the ribbon and its moving lights sample the same cubic with horizontal tangents.
export const connectionPoint = (
    a: CanvasEnginePoint,
    b: CanvasEnginePoint,
    t: number,
): CanvasEnginePoint => ({
    x: a.x + (b.x - a.x) * t * (1.5 + t * (t - 1.5)),
    y: a.y + (b.y - a.y) * t * t * (3 - 2 * t),
})

// Stop at each stroke's outer edge, using the direction of the curve near
// that end. This keeps short links from cutting through the icon or ring.
const connectionPort = (
    center: CanvasEnginePoint,
    other: CanvasEnginePoint,
    radius: number,
): CanvasEnginePoint => {
    const distance = Math.hypot(other.x - center.x, other.y - center.y)

    if (
        distance <= radius
        || !radius
    )
        return center

    const tangent = connectionPoint(
        center,
        other,
        Math.min(0.5, radius / distance),
    )
    const x = tangent.x - center.x
    const y = tangent.y - center.y
    const scale = radius / (Math.hypot(x, y) || 1)

    return {
        x: center.x + x * scale,
        y: center.y + y * scale,
    }
}

const segments = 48

export const createRibbon = (): MeshData => {
    const positions = new Float32Array((segments + 1) * 4)
    const uvs = new Float32Array(positions.length)
    const indices = new Uint32Array(segments * 6)

    for (let i = 0; i < segments; i++) {
        const k = 2 * i
        indices.set([k, k + 1, k + 2, k + 2, k + 1, k + 3], i * 6)
    }

    return {
        positions,
        uvs,
        indices,
        version: 0,
    }
}

export const traceRibbon = (
    mesh: MeshData,
    a: CanvasEnginePoint,
    b: CanvasEnginePoint,
    progress: number,
    width: number,
): void => {
    for (let i = 0; i <= segments; i++) {
        const t = (progress * i) / segments
        const {
            x,
            y,
        } = connectionPoint(
            a,
            b,
            t,
        )
        const dx = (b.x - a.x) * (1.5 - 3 * t * (1 - t))
        const dy = (b.y - a.y) * 6 * t * (1 - t)
        const half = (width * 0.5) / (Math.hypot(dx, dy) || 1)
        const offset = 4 * i
        mesh.positions[offset] = x - dy * half
        mesh.positions[offset + 1] = y + dx * half
        mesh.positions[offset + 2] = x + dy * half
        mesh.positions[offset + 3] = y - dx * half
        mesh.uvs[offset] = t
        mesh.uvs[offset + 2] = t
        mesh.uvs[offset + 3] = 1
    }

    mesh.version++
}
