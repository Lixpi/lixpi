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

type SwarmChild = {
    agent: number
    enter: number
    returnAt: number
    offset: CanvasEnginePoint
    followerOffset?: CanvasEnginePoint
}

type SwarmBranch = SwarmChild & {
    children?: readonly SwarmBranch[]
}

export type SwarmOptions = {
    previewMotion?: boolean
    agents: readonly SwarmAgent[]
    handoffs: readonly SwarmHandoff[]
    children?: readonly (SwarmBranch & { parent: number })[]
}

export type SwarmSequence = Omit<SwarmOptions, 'children'> & {
    children?: readonly (SwarmChild & { parent: number })[]
}

// Give each instance its own slot once, in parent-first order. Two workers
// with the same icon can own different branches and receive different replies.
export const prepareSwarm = (options: SwarmOptions): SwarmSequence => {
    const children: (SwarmChild & { parent: number })[] = []
    const append = (
        branch: SwarmBranch,
        parent: number,
    ) => {
        const index = options.agents.length + children.length
        children.push({
            ...branch,
            parent,
        })

        for (const child of branch.children ?? [])
            append(child, index)
    }

    for (const branch of options.children ?? [])
        append(branch, branch.parent)

    return {
        ...options,
        children,
    }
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
    trackRadius: 200,
    dotRadius: 15,
    spectrum: ['#ff9666', '#ffe783', '#4bf4dc', '#76aaff', '#caa2ff', '#ff81ad'],
}

export const outerEdge = (ring: typeof haloRing) => ((ring.radius + ring.stroke / 2) * ring.scale) / ring.size
const haloEdge = outerEdge(haloRing)
const orbitEdge = outerEdge(leaderRing)

const foldDuration = 0.78
const launchDuration = 0.24
const replyDuration = 0.26
const impactDuration = 0.13
const foldTime = (sequence: SwarmSequence) => {
    let at = (sequence.handoffs.at(-1)?.at ?? 3.3) + 0.88

    for (const child of sequence.children ?? [])
        at = Math.max(at, child.returnAt + replyDuration + impactDuration)

    return at
}
export const swarmDuration = (sequence: SwarmSequence) => foldTime(sequence) + foldDuration

// Share the lead's quick acceleration and soft landing with both levels
// of dispatch. Most branches are at rest between handoffs.
const handoffEase = (
    age: number,
    duration: number,
) => {
    if (age <= 0)
        return 0

    if (age >= duration)
        return 1

    return Easing.shiftingGradientTransition(age / duration)
}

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

export type SwarmLink = {
    from: CanvasEnginePoint
    to: CanvasEnginePoint
    opacity: number
    progress: number
    vertical?: boolean
    sparkPhase?: number
    returning?: boolean
}

// On completion the lights reverse from their current positions. The last
// light carries the far end of the wire back to the parent.
export const sparkPosition = (
    link: SwarmLink,
    index: number,
    seconds: number,
    spark: number,
) => {
    const phase = link.sparkPhase ?? seconds * 0.39 + index * 0.213
    const t = (phase + spark * 0.5) % 1

    return link.returning ? t * link.progress : t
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
    const travel = step < 0 ? 1 : handoffEase(handoffAge, 0.38)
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
        const shift = handoffEase(handoffAge - delay, index === leader ? 0.43 : 0.6)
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
            weight,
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

    const links: SwarmLink[] = nodes.map((node, index) => {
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
    })

    for (const child of sequence.children ?? []) {
        // Only primary spokes follow the traveling ring. A child remains
        // attached to its original parent through every handoff.
        const parent = nodes[child.parent]
        const offset = interpolatePoint(
            child.followerOffset ?? child.offset,
            child.offset,
            clamp(parent.weight),
        )
        const age = t - child.enter
        const replyAge = t - child.returnAt
        // The icon meets the outgoing spark, overshoots slightly and
        // settles. A short kick on completion releases the return spark.
        const appear = handoffEase(age - 0.04, 0.145)
        const settle = 1 + 0.13 * (1 - handoffEase(age - 0.14, 0.12))
        const kick = 1 + 0.14 * handoffEase(replyAge, 0.05)
        const disappear = handoffEase(replyAge - 0.035, 0.13)
        const visibility = appear * (1 - disappear)
        const point = {
            x: parent.x + offset.x,
            y: parent.y + offset.y,
        }
        const childRadius = child.parent < agents.length ? 23 : 18
        const bodyRadius = childRadius * visibility * settle * kick
        nodes.push({
            ...point,
            age,
            weight: 0,
            radius: bodyRadius,
            opacity: visibility,
        })

        const separation = Math.hypot(parent.x - orbit.x, parent.y - orbit.y)
        const parentRadius = Math.max(parent.radius * haloEdge, orbitRadius - separation)
        const progress = handoffEase(age, launchDuration) * (1 - handoffEase(replyAge, replyDuration))
        // Sample close to the parent end so siblings leave the same
        // small arc of the ring and fan out toward their own halos.
        const vertical = Math.abs(offset.y) > Math.abs(offset.x)
        links.push({
            from: connectionPort(
                parent,
                point,
                parentRadius,
                vertical,
                0.08,
            ),
            to: connectionPort(
                point,
                parent,
                Math.max(childRadius, bodyRadius) * haloEdge,
                vertical,
            ),
            vertical,
            progress,
            opacity: handoffEase(age, 0.08) * (1 - handoffEase(replyAge - replyDuration, impactDuration)),
            sparkPhase: Math.max(
                0,
                Math.min(age, child.returnAt - child.enter),
            ) * 0.72,
            returning: replyAge >= 0,
        })
    }

    return {
        nodes,
        leader,
        orbit,
        radius,
        ringOpacity: ease((t - 0.13) / 0.28),
        links,
    }
}

// The ribbon and its lights follow the same cubic along the fan's main axis.
export const connectionPoint = (
    a: CanvasEnginePoint,
    b: CanvasEnginePoint,
    t: number,
    vertical = false,
): CanvasEnginePoint => {
    const along = t * (1.5 + t * (t - 1.5))
    const across = t * t * (3 - 2 * t)

    return {
        x: a.x + (b.x - a.x) * (vertical ? across : along),
        y: a.y + (b.y - a.y) * (vertical ? along : across),
    }
}

// Stop at each stroke's outer edge, using the direction of the curve near
// that end. This keeps short links from cutting through the icon or ring.
const connectionPort = (
    center: CanvasEnginePoint,
    other: CanvasEnginePoint,
    radius: number,
    vertical = false,
    maxSample = 0.5,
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
        Math.min(maxSample, radius / distance),
        vertical,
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
    vertical = false,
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
            vertical,
        )
        const along = 1.5 - 3 * t * (1 - t)
        const across = 6 * t * (1 - t)
        const dx = (b.x - a.x) * (vertical ? across : along)
        const dy = (b.y - a.y) * (vertical ? along : across)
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
