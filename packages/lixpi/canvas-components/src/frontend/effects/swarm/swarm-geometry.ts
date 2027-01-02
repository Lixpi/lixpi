import {
    type CanvasEnginePoint,
} from '@lixpi/canvas-engine/shared'
import {
    type MeshData,
} from '@lixpi/canvas-engine/frontend/rendering'

export type SwarmAgent = {
    label: string
    color: string
    fan?: CanvasEnginePoint
    expanded: CanvasEnginePoint
    enter: number
}

export type SwarmHandoff = {
    at: number
    leader: number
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

const foldAt = 3.91
const foldDuration = 0.49
export const swarmDuration = foldAt + foldDuration

export const swarmFrame = (
    sequence: SwarmSequence,
    seconds: number,
) => {
    const {
        agents,
        handoffs,
    } = sequence
    const t = Math.min(seconds, swarmDuration)
    const spread = ease((t - 1.71) / 0.37) * (1 - ease((t - foldAt) / foldDuration))
    const extraOpacity = 1 - ease((t - foldAt) / 0.24)
    const nodes = agents.map((agent, index) => {
        const point = agent.fan ? interpolatePoint(
            agent.fan,
            agent.expanded,
            spread,
        ) : agent.expanded
        const age = t - agent.enter
        const progress = clamp(age / 0.24)
        const appearance = 1 + 2.45 * (progress - 1) ** 3 + 1.45 * (progress - 1) ** 2
        const opacity = ease(age / 0.16) * (agent.fan ? 1 : extraOpacity)
        const radius = agent.fan
            ? index === 0
                ? 56
                : 40
            : 32

        return {
            ...point,
            opacity,
            age,
            ring: 0,
            radius: (radius + (32 - radius) * spread) * appearance,
        }
    })

    const next = handoffs.findIndex(step => step.at > t)
    const step = (next < 0 ? handoffs.length : next) - 1
    const leader = handoffs[step]?.leader ?? 0
    const previous = handoffs[step - 1]?.leader ?? 0
    const age = t - (handoffs[step]?.at ?? 0)
    const travel = step < 0 ? 1 : ease(age / 0.19)
    const orbit = interpolatePoint(
        nodes[previous],
        nodes[leader],
        travel,
    )
    const radius = nodes[previous].radius + (nodes[leader].radius - nodes[previous].radius) * travel
    const outgoing = next < 0 ? 1 : ease((handoffs[next].at - t) / 0.09)

    // Leave room below the orbit as it settles around each new leader.
    nodes[previous].ring = 1 - travel
    nodes[leader].ring = travel

    return {
        nodes,
        spread,
        leader,
        orbit,
        radius,
        ringOpacity: ease((t - 0.13) / 0.28),
        links: nodes.map((node, index) => {
            const duration = step < 0 ? 0.31 : 0.24
            const elapsed = step < 0 ? node.age + 0.065 : age
            const progress = ease(elapsed / duration)
            const opacity = leader === index ? 0 : outgoing * (step < 0 ? ease(elapsed / 0.1) : 1)
                * (agents[index].fan ? 1 : extraOpacity)

            return {
                opacity,
                progress,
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
