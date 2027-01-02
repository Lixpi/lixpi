import {
    type TextureInput,
} from '@lixpi/canvas-engine/frontend/rendering'
import {
    haloRing,
    leaderRing,
} from './swarm-geometry.ts'

const circle = Math.PI * 2

// Only bake texture inputs here. The scene, animation and compositing belong
// to the engine's drawing scope.
const texture = (
    width: number,
    height: number,
    paint: (ctx: OffscreenCanvasRenderingContext2D) => void,
): TextureInput & { source: OffscreenCanvas } => {
    const source = new OffscreenCanvas(width, height)
    const context = source.getContext('2d')!
    context.translate(width / 2, height / 2)
    paint(context)

    return {
        kind: 'image',
        source,
        mipmaps: true,
    }
}

const glow = (
    ctx: OffscreenCanvasRenderingContext2D,
    x: number,
    y: number,
    radius: number,
    color: string,
): void => {
    const light = ctx.createRadialGradient(
        x,
        y,
        0,
        x,
        y,
        radius,
    )
    light.addColorStop(0, color)
    light.addColorStop(1, 'transparent')
    ctx.fillStyle = light
    ctx.fillRect(
        x - radius,
        y - radius,
        radius * 2,
        radius * 2,
    )
}

// Decode once before the timeline starts. The browser preserves SVG transforms,
// compound paths and aspect ratios, including the inverted Lixpi coordinate system.
export const decodeIcon = async (svg: string): Promise<HTMLImageElement> => {
    const image = new Image()
    image.src = `data:image/svg+xml,${encodeURIComponent(svg)}`
    await image.decode()

    return image
}

export const iconTexture = (
    icon: HTMLImageElement,
    ink: string,
) =>
    texture(
        256,
        256,
        ctx => {
            const scale = 252 / Math.max(icon.naturalWidth, icon.naturalHeight)
            const width = icon.naturalWidth * scale
            const height = icon.naturalHeight * scale
            ctx.drawImage(
                icon,
                -width / 2,
                -height / 2,
                width,
                height,
            )

            // A translucent tint blends with the SVG colors while preserving the silhouette.
            ctx.globalCompositeOperation = 'source-atop'
            ctx.fillStyle = ink
            ctx.fillRect(
                -128,
                -128,
                256,
                256,
            )
        },
    )

// Fit the painted silhouette inside a common circle. Measuring the farthest
// opaque pixel once keeps diagonal marks clear of the rim without shrinking
// round marks to the diagonal of their transparent bounding box.
export const iconScale = (source: OffscreenCanvas): number => {
    const size = source.width
    const half = size / 2
    const { data } = source.getContext('2d')!.getImageData(
        0,
        0,
        size,
        size,
    )
    let farthest = 0

    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            if (data[4 * (y * size + x) + 3] < 128)
                continue

            const distanceSquared = (x + 0.5 - half) ** 2 + (y + 0.5 - half) ** 2
            farthest = Math.max(farthest, distanceSquared)
        }
    }

    return (size * 0.91) / (Math.sqrt(farthest) || half)
}

export const haloTexture = (color: string): TextureInput =>
    texture(
        haloRing.size,
        haloRing.size,
        ctx => {
            glow(
                ctx,
                0,
                0,
                240,
                `${color}15`,
            )
            glow(
                ctx,
                0,
                0,
                130,
                `${color}30`,
            )
            glow(
                ctx,
                0,
                0,
                75,
                `${color}47`,
            )
            ctx.beginPath()
            ctx.arc(
                0,
                0,
                haloRing.radius,
                0,
                circle,
            )
            ctx.strokeStyle = `${color}62`
            ctx.lineWidth = haloRing.stroke
            ctx.stroke()
        },
    )

const spectrumStroke = (
    ctx: OffscreenCanvasRenderingContext2D,
    radius: number,
) => {
    const { spectrum } = leaderRing
    const gradient = ctx.createConicGradient(
        0,
        0,
        0,
    )
    spectrum.forEach((color, index) => gradient.addColorStop(index / spectrum.length, color))
    gradient.addColorStop(1, spectrum[0])
    ctx.beginPath()
    ctx.arc(
        0,
        0,
        radius,
        0,
        circle,
    )
    ctx.strokeStyle = gradient
}

export const rimTexture = (): TextureInput =>
    texture(
        leaderRing.size,
        leaderRing.size,
        ctx => {
            spectrumStroke(ctx, leaderRing.radius)
            ctx.lineWidth = leaderRing.stroke
            ctx.globalAlpha = 0.34
            ctx.stroke()
        },
    )

export const orbitTexture = (): TextureInput =>
    texture(
        leaderRing.size,
        leaderRing.size,
        ctx => {
            const {
                trackRadius,
                dotRadius,
                spectrum,
            } = leaderRing
            spectrumStroke(ctx, trackRadius)
            ctx.lineWidth = 4
            ctx.shadowColor = '#ebdeff99'
            ctx.shadowBlur = 8
            ctx.stroke()
            ctx.shadowBlur = 0

            for (const color of spectrum) {
                glow(
                    ctx,
                    trackRadius,
                    0,
                    41,
                    `${color}96`,
                )
                glow(
                    ctx,
                    trackRadius,
                    0,
                    dotRadius,
                    color,
                )
                glow(
                    ctx,
                    trackRadius,
                    0,
                    8,
                    '#ffffff',
                )
                ctx.rotate(circle / spectrum.length)
            }
        },
    )

export const sparkTexture = (color: string): TextureInput =>
    texture(
        96,
        96,
        ctx => {
            glow(
                ctx,
                0,
                0,
                48,
                `${color}46`,
            )
            glow(
                ctx,
                0,
                0,
                22,
                `${color}a8`,
            )
            ctx.scale(1, 0.13)
            glow(
                ctx,
                0,
                0,
                42,
                color,
            )
            ctx.scale(0.11, 7)
            glow(
                ctx,
                0,
                0,
                33,
                color,
            )
            ctx.resetTransform()
            glow(
                ctx,
                48,
                48,
                9,
                '#ffffff',
            )
        },
    )

export const linkTexture = (
    from: string,
    to: string,
): TextureInput =>
    texture(
        128,
        32,
        ctx => {
            const gradient = ctx.createLinearGradient(
                -64,
                0,
                64,
                0,
            )
            gradient.addColorStop(0, from)
            gradient.addColorStop(0.5, '#a4a9c3')
            gradient.addColorStop(1, to)
            ctx.fillStyle = gradient
            ctx.fillRect(
                -64,
                -16,
                128,
                32,
            )
            ctx.globalCompositeOperation = 'destination-in'
            const feather = ctx.createLinearGradient(
                0,
                -16,
                0,
                16,
            )
            feather.addColorStop(0, 'transparent')
            feather.addColorStop(0.44, '#ffffff')
            feather.addColorStop(0.56, '#ffffff')
            feather.addColorStop(1, 'transparent')
            ctx.fillStyle = feather
            ctx.fillRect(
                -64,
                -16,
                128,
                32,
            )
        },
    )

export const atmosphereTexture = (): TextureInput =>
    texture(
        1280,
        1024,
        ctx => {
            glow(
                ctx,
                -315,
                -40,
                320,
                '#ff85441c',
            )
            glow(
                ctx,
                267,
                -66,
                365,
                '#357fff1a',
            )
            glow(
                ctx,
                34,
                182,
                330,
                '#7062ff17',
            )
            // Stable, sparse dust with a transparent falloff at the edges.
            let state = 73
            const sample = () => {
                state = (state * 16807) % 2147483647

                return state / 2147483647
            }
            ctx.fillStyle = '#9aacc9'

            for (let i = 0; i < 1450; i++) {
                const x = sample() * 2 - 1
                const y = sample() * 2 - 1
                const radius = 0.4 + sample() * 1.4
                ctx.globalAlpha = Math.max(0, 1 - x * x - y * y) * sample() * 0.36
                ctx.fillRect(
                    x * 640,
                    y * 512,
                    radius,
                    radius,
                )
            }
        },
    )
