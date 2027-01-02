import {
    type MeshData,
} from '@lixpi/canvas-engine/frontend/rendering'
import {
    type CanvasEnginePoint,
} from '@lixpi/canvas-engine/shared'
import {
    haloRing,
    leaderRing,
    outerEdge,
    orbitAngle,
    type swarmFrame,
} from './swarm-geometry.ts'

const count = 160
const step = (2 * Math.PI) / count
const directions = Array.from(
    { length: count },
    (_, index) => ({
        x: Math.cos(index * step),
        y: Math.sin(index * step),
    }),
)

// The center and outer boundary stay fixed. Two rows of vertices straddle
// the stroke and move together so its width stays constant. The first row
// keeps the center of the halo undistorted.
const ringMesh = (ring: typeof haloRing): MeshData => {
    const radii = [ring.radius - 14, ring.radius - 2, ring.radius + 2, ring.size / 2]
    const positions = new Float32Array(2 + count * 8)
    const indices = new Uint32Array(count * 21)
    let cursor = 0

    for (let i = 0; i < count; i++) {
        const first = 1 + 4 * i
        const next = 1 + 4 * ((i + 1) % count)
        indices.set([0, first, next], cursor)
        cursor += 3

        for (const [row, radius] of radii.entries()) {
            const a = first + row
            const b = next + row
            positions[2 * a] = (directions[i].x * radius) / ring.size
            positions[2 * a + 1] = (directions[i].y * radius) / ring.size

            if (row > 0) {
                indices.set([a - 1, a, b, a - 1, b, b - 1], cursor)
                cursor += 6
            }
        }
    }

    return {
        positions,
        uvs: positions.map(value => value + 0.5),
        indices,
        version: 0,
    }
}

// The texture rotates under the wires. Convert each live endpoint to the
// mesh's local angle, leaving a circular arc with a soft transition on both sides.
const pinPort = (
    weights: Float32Array,
    center: CanvasEnginePoint,
    port: CanvasEnginePoint,
    edge: number,
    rotation: number,
) => {
    const x = port.x - center.x
    const y = port.y - center.y
    const gap = Math.abs(Math.hypot(x, y) - edge)

    if (gap > 12)
        return

    const sector = (Math.atan2(y, x) - rotation) / step
    const nearest = Math.round(sector)

    for (let i = nearest - 10; i <= nearest + 10; i++) {
        const slot = ((i % count) + count) % count
        const distance = Math.abs(i - sector)
        const t = Math.min(
            1,
            Math.max(
                0,
                (distance - 3) / 6,
                (gap - 1) / 11,
            ),
        )
        weights[slot] = Math.min(weights[slot], t * t * (3 - 2 * t))
    }
}

// The rainbow lights, rim and halo have independent speeds and directions.
// The slower oscillations change the pace without discontinuities between laps.
export const rippleMotion = (
    seconds: number,
    braking = 0,
) => ({
    seconds,
    strength: 1 - smooth(braking),
    orbit: orbitAngle(seconds),
    rim: -0.61 * seconds + 0.24 * Math.sin(1.36 * seconds) + 0.12 * Math.sin(0.81 * seconds),
    halo: 0.84 * seconds + 0.31 * Math.sin(1.61 * seconds + 0.8),
})

const innerAmplitude = 1.05
const outerAmplitude = 2.35
const lightSpacing = (2 * Math.PI) / leaderRing.spectrum.length
const protectedRadius = leaderRing.dotRadius + 1
const outerClearance = leaderRing.radius - leaderRing.stroke / 2 - leaderRing.trackRadius - protectedRadius
const innerLimit = ((leaderRing.trackRadius - protectedRadius) * leaderRing.scale) / leaderRing.size

// Interpolate random targets in time and around the seam. Sampling at
// animation time keeps the same crest continuous across slow or skipped frames.
const bands = 13
const smooth = (t: number) => t * t * (3 - 2 * t)
const randomTarget = (index: number) => {
    const value = Math.sin(index * 12.9898) * 43758.5453

    return 2 * (value - Math.floor(value)) - 1
}

export const createRipple = (actor?: number) => {
    const outer = actor === undefined
    const ring = outer ? leaderRing : haloRing
    const mesh = ringMesh(ring)
    const rest = mesh.positions.slice()
    const weights = new Float32Array(count)
    const variation = new Float32Array(bands)
    const seed = outer ? 317 : 977 * (1 + (actor ?? 0))
    let moving = false

    const update = (
        frame: ReturnType<typeof swarmFrame>,
        motion: ReturnType<typeof rippleMotion>,
        animate: boolean,
    ) => {
        const node = actor === undefined ? undefined : frame.nodes[actor]
        const center = node ?? frame.orbit
        const edge = (node?.radius ?? frame.radius) * outerEdge(ring)
        let strength = animate
            && edge > 0
            ? motion.strength * (node?.weight ?? 1)
            : 0

        if (
            node
            && strength
        ) {
            // Fade the wave to a circle before the moving lights sweep
            // over a leaving or arriving agent's stationary halo.
            const separation = Math.hypot(center.x - frame.orbit.x, center.y - frame.orbit.y)
            const clearance = frame.radius * innerLimit - separation - edge
            strength *= Math.min(
                1,
                Math.max(0, clearance / ((node.radius * haloRing.scale * innerAmplitude) / haloRing.size)),
            )
        }

        if (!strength) {
            if (!moving)
                return false

            moving = false
            mesh.positions.set(rest)
            mesh.version++

            return true
        }

        moving = true
        const rotation = outer ? motion.rim : 0
        weights.fill(1)

        for (const link of frame.links) {
            if (link.opacity <= 0)
                continue

            pinPort(
                weights,
                center,
                link.from,
                edge,
                rotation,
            )

            if (!outer)
                pinPort(
                    weights,
                    center,
                    link.to,
                    edge,
                    rotation,
                )
        }

        // Short ripples drift past one another at different speeds. Their
        // weights add to one so even aligned crests stay shallow.
        const { seconds } = motion
        const drift = outer ? motion.rim : motion.halo
        const amplitude = strength * (outer ? outerAmplitude : innerAmplitude)
        const beat = seconds * (outer ? 2.7 : 3.1)
        const interval = Math.floor(beat)
        const blend = smooth(beat - interval)

        for (let i = 0; i < bands; i++) {
            const key = seed + interval * bands + i
            variation[i] = randomTarget(key) * (1 - blend) + randomTarget(key + bands) * blend
        }

        for (let i = 0; i < count; i++) {
            const theta = i * step + rotation
            const band = (i * bands) / count
            const left = Math.floor(band)
            const right = (left + 1) % bands
            const offset = variation[left] + (variation[right] - variation[left]) * smooth(band - left)
            const mix = 0.3 + 0.12 * offset
            const wave = 0.5 * Math.sin(8 * theta - 7.4 * drift + 0.9 * offset)
                + mix * Math.sin(11 * theta - 4.8 * drift + 1.3 - offset)
                + (0.5 - mix) * Math.sin(15 * theta + 2.2 * drift + 0.5)
            let shift = wave * amplitude * (0.84 + 0.16 * offset)

            // Limit inward dips only in the arcs swept by the bright dots.
            // A soft shoulder prevents a moving dot from leaving a dent.
            if (
                outer
                && shift < 0
            ) {
                const turns = (theta - motion.orbit) / lightSpacing
                const distance = Math.abs(turns - Math.round(turns)) * lightSpacing * leaderRing.trackRadius
                const t = Math.min(
                    1,
                    Math.max(0, (distance - protectedRadius - 8) / 36),
                )
                const limit = outerClearance + (outerAmplitude - outerClearance) * t * t * (3 - 2 * t)
                shift *= limit / outerAmplitude
            }

            const displacement = (shift * weights[i]) / ring.size
            const x = directions[i].x * displacement
            const y = directions[i].y * displacement
            const k = 4 + 8 * i
            mesh.positions[k] = rest[k] + x
            mesh.positions[k + 1] = rest[k + 1] + y
            mesh.positions[k + 2] = rest[k + 2] + x
            mesh.positions[k + 3] = rest[k + 3] + y
        }

        mesh.version++

        return true
    }

    return {
        mesh,
        update,
    }
}
