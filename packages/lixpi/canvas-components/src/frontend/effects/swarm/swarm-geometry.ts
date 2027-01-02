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
    verticalTargets?: readonly number[]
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

type ResearchTopic = {
    name: string
    method: string
    count: number
}

export type SwarmResult = {
    title: string
    summary: string
    color: string
    duration: number
} & ({
    kind: 'papers'
    hypothesis: string
    topics: readonly [ResearchTopic, ResearchTopic, ResearchTopic]
} | {
    kind: 'evaluation'
    method: string
    metric: string
    ranking: readonly [number, number]
    latency: readonly [number, number]
    baseline: number
    epochs: readonly [number, number, ...number[]]
} | {
    kind: 'report'
    finding: string
    recommendation: string
    tradeoff: string
    budget: number
    trials: readonly {
        label: string
        latency: number
        recall: number
    }[]
    files: readonly [string, string, string]
})

// While the lead is present the chart bottoms and the report top face it.
// The same two columns grow into the space it leaves behind.
export const resultLayout = {
    papers: {
        previewEdge: -141,
        x: -462,
        y: -139,
        width: 466,
        height: 400,
    },
    evaluation: {
        previewEdge: -141,
        x: 28,
        y: -139,
        width: 466,
        height: 400,
    },
    report: {
        previewEdge: 170,
        x: -462,
        y: 274,
        width: 956,
        height: 370,
    },
}

export type SwarmOptions = {
    brief?: {
        question: string
        task: string
        constraint: string
    }
    previewMotion?: boolean
    results?: readonly [SwarmResult, ...SwarmResult[]]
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

const launchDuration = 0.24
const replyDuration = 0.26
const impactDuration = 0.13
const workerStagger = 0.02
const workerReturn = 0.53

// With results, start folding as soon as the last leader lands. The workers
// send their replies during the fold and clear the way for the first note.
const finale = (sequence: SwarmSequence) => {
    let foldAt = (sequence.handoffs.at(-1)?.at ?? 3.3) + (sequence.results ? 0.48 : 0.88)

    for (const child of sequence.children ?? [])
        foldAt = Math.max(foldAt, child.returnAt + replyDuration + impactDuration)

    const foldDuration = sequence.results ? 0.42 : 0.78
    const home = foldAt + foldDuration
    const collect = home - 0.18
    const publish = collect + (sequence.agents.length - 1) * workerStagger + workerReturn

    return {
        foldAt,
        foldDuration,
        home,
        collect,
        publish,
    }
}

const handoffDuration = 0.38
const resultStagger = 0.025
const findingDelay = 0.09
const holdResults = 0.19
const resultStroke = 0.16
const closeDuration = 0.12
const finishDuration = resultStroke + closeDuration + handoffDuration
const previewScale = 0.8
const resultHub = {
    x: 16,
    y: -8,
}
const strokeProgress = (
    age: number,
    duration = 0.31,
) => ease(age / duration)
const iconScale = (
    age: number,
    duration = 0.24,
) => {
    const progress = clamp(age / duration)

    return progress === 0 ? 0 : 1 + 2.45 * (progress - 1) ** 3 + 1.45 * (progress - 1) ** 2
}

export const swarmDuration = (sequence: SwarmSequence) => {
    const {
        home,
        publish,
    } = finale(sequence)

    if (!sequence.results)
        return home

    return Math.max(...sequence.results.map((result, index) => publish + index * resultStagger + findingDelay + result.duration)) + holdResults + finishDuration
}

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
    // Use the exact center after landing. Even a subpixel difference can
    // revive the self-link when both radii reach zero at the end.
    if (travel === 1)
        return {
            x: to.x,
            y: to.y,
        }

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
    // Interpolate between horizontal (0) and vertical (1) tangents as
    // leadership changes. The mesh and traveling lights use the same curve.
    verticalWeight?: number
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
    const value = phase + spark * 0.5
    const t = value - Math.floor(value)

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
    const {
        foldAt,
        foldDuration,
        home,
        collect,
        publish,
    } = finale(sequence)
    const t = Math.min(seconds, home)
    const spread = ease((t - 2.28) / 0.86) * (1 - ease((t - foldAt) / foldDuration))
    const next = handoffs.findIndex(step => step.at > t)
    const step = (next < 0 ? handoffs.length : next) - 1
    const leader = handoffs[step]?.leader ?? 0
    const previous = handoffs[step - 1]?.leader ?? 0
    const handoffAge = t - (handoffs[step]?.at ?? 0)
    const travel = step < 0 ? 1 : handoffEase(handoffAge, handoffDuration)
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
        const appearance = iconScale(age)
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

    // Release the wires before the ring closes or the results move.
    const exit = sequence.results
        && seconds > home
        ? seconds - swarmDuration(sequence) + finishDuration
        : -1
    const reframe = sequence.results ? handoffEase(seconds - home, publish - home) : 0
    const retract = strokeProgress(resultStroke - exit, resultStroke)
    const closedAt = resultStroke + closeDuration
    const expand = handoffEase(exit - closedAt, handoffDuration)
    const revealBrief = ease((expand - 0.85) / 0.15)
    const lead = nodes[leader]

    if (reframe > 0) {
        const center = interpolatePoint(
            lead,
            resultHub,
            reframe,
        )
        lead.x = center.x
        lead.y = center.y
        // Reverse the entrance at full opacity once the last stroke has
        // returned. The mark and both outlines contract as a single unit.
        lead.radius *= iconScale(closedAt - exit, closeDuration)

        if (!lead.radius)
            lead.opacity = 0
    }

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
        const before = handoffs[step - 1]?.verticalTargets?.includes(index) ? 1 : 0
        const after = handoffs[step]?.verticalTargets?.includes(index) ? 1 : 0
        const verticalWeight = before + (after - before) * travel

        return {
            opacity: ease(gap / 12) * ease(elapsed / 0.1),
            progress: strokeProgress(elapsed),
            verticalWeight,
            from: connectionPort(
                orbit,
                node,
                orbitRadius,
                verticalWeight,
            ),
            to: connectionPort(
                node,
                orbit,
                haloRadius,
                verticalWeight,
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
        const verticalWeight = Math.abs(offset.y) > Math.abs(offset.x) ? 1 : 0
        links.push({
            from: connectionPort(
                parent,
                point,
                parentRadius,
                verticalWeight,
                0.08,
            ),
            to: connectionPort(
                point,
                parent,
                Math.max(childRadius, bodyRadius) * haloEdge,
                verticalWeight,
            ),
            verticalWeight,
            progress,
            opacity: handoffEase(age, 0.08) * (1 - handoffEase(replyAge - replyDuration, impactDuration)),
            sparkPhase: Math.max(
                0,
                Math.min(age, child.returnAt - child.enter),
            ) * 0.72,
            returning: replyAge >= 0,
        })
    }

    // Let the final lead land, then pull the workers' last messages home.
    // Keep the result wires in the same list so the rim also protects their ports.
    if (
        sequence.results
        && seconds > collect
    ) {
        for (let index = 0; index < agents.length; index++) {
            if (index === leader)
                continue

            const start = collect + index * workerStagger
            const age = seconds - start

            if (age < 0)
                continue

            const node = nodes[index]
            const link = links[index]
            node.opacity = 1 - handoffEase(age, 0.26)
            node.radius *= node.opacity
            link.progress = 1 - handoffEase(age, 0.45)
            link.opacity *= ease((workerReturn - age) / 0.14)
            link.returning = true
            link.sparkPhase = start * 0.39 + index * 0.213
        }
    }

    const scale = previewScale + (1 - previewScale) * expand
    const results = (sequence.results ?? []).map((result, index) => {
        const start = publish + index * resultStagger
        const age = seconds - start
        const appear = handoffEase(age, 0.18)
        const layout = resultLayout[result.kind]
        const side = result.kind === 'report' ? 1 : -1
        const centerX = layout.x + layout.width / 2
        const edge = layout.y - side * layout.height / 2
        const inlet = {
            x: resultHub.x + (centerX - resultHub.x) * scale,
            y: layout.previewEdge + (edge - layout.previewEdge) * expand,
        }
        const progress = strokeProgress(age, resultStroke) * retract
        links.push({
            from: connectionPort(
                orbit,
                inlet,
                orbitRadius,
                1,
                0.34,
            ),
            to: inlet,
            verticalWeight: 1,
            opacity: progress > 0 ? 1 : 0,
            progress,
        })

        // Scale each panel about its inlet so the tip stays on the border.
        const size = scale * (0.97 + 0.03 * appear)

        return {
            position: {
                x: inlet.x - layout.width * size / 2,
                y: inlet.y + side * layout.height * size / 2,
            },
            opacity: handoffEase(age - 0.065, 0.12),
            scale: size,
            progress: handoffEase(age - findingDelay, result.duration),
        }
    })

    return {
        nodes,
        results,
        brief: {
            position: {
                x: 16,
                y: -403 - 10 * (1 - revealBrief),
            },
            opacity: sequence.brief ? revealBrief : 0,
        },
        leader,
        orbit,
        radius,
        ringOpacity: radius > 0 ? ease((t - 0.13) / 0.28) : 0,
        reframe,
        expand,
        links,
    }
}

// The ribbon and its lights follow the same cubic along the fan's main axis.
export const connectionPoint = (
    a: CanvasEnginePoint,
    b: CanvasEnginePoint,
    t: number,
    verticalWeight = 0,
): CanvasEnginePoint => {
    const along = t * (1.5 + t * (t - 1.5))
    const across = t * t * (3 - 2 * t)

    return {
        x: a.x + (b.x - a.x) * (along + (across - along) * verticalWeight),
        y: a.y + (b.y - a.y) * (across + (along - across) * verticalWeight),
    }
}

// Stop at each stroke's outer edge, using the direction of the curve near
// that end. This keeps short links from cutting through the icon or ring.
const connectionPort = (
    center: CanvasEnginePoint,
    other: CanvasEnginePoint,
    radius: number,
    verticalWeight = 0,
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
        verticalWeight,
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
    verticalWeight = 0,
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
            verticalWeight,
        )
        const along = 1.5 - 3 * t * (1 - t)
        const across = 6 * t * (1 - t)
        const dx = (b.x - a.x) * (along + (across - along) * verticalWeight)
        const dy = (b.y - a.y) * (across + (along - across) * verticalWeight)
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
