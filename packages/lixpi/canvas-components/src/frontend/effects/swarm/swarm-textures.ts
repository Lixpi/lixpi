import {
    type TextureInput,
} from '@lixpi/canvas-engine/frontend/rendering'
import { CircularGlassMaterial } from '../glass/glass-material.ts'
import { createCanvasEffectsTheme } from '../../theme/effects-theme.ts'

const circle = Math.PI * 2

// Only bake texture inputs here. The scene, animation and compositing belong
// to the engine's drawing scope, including the lettering.
const texture = (
    width: number,
    height: number,
    paint: (ctx: OffscreenCanvasRenderingContext2D) => void,
): TextureInput => {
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

// Share the expensive refraction and rim sample across every color.
export const bakeLens = (): OffscreenCanvas => {
    const glass = createCanvasEffectsTheme().circularGlass
    const size = 192
    const disc = new CircularGlassMaterial(
        ['#66718a', '#9099ac', '#b4c3dc'],
        1,
        {
            ...glass.material,
            shadowColor: '#162448',
        },
        {
            size,
            rimFeatherFraction: 0.025,
            discStyle: glass.discMaterial,
        },
    ).bake()
    const lens = new OffscreenCanvas(size, size)
    const ctx = lens.getContext('2d')!
    const image = ctx.createImageData(size, size)
    image.data.set(disc.rgba)
    ctx.putImageData(
        image,
        0,
        0,
    )

    return lens
}

export const orbTexture = (
    color: string,
    lens: OffscreenCanvas,
): TextureInput =>
    texture(
        200,
        200,
        ctx => {
            ctx.beginPath()
            ctx.arc(
                0,
                0,
                96,
                0,
                circle,
            )
            ctx.clip()
            const body = ctx.createRadialGradient(
                -24,
                -29,
                0,
                0,
                0,
                101,
            )
            body.addColorStop(0, '#ffffff')
            body.addColorStop(0.12, '#ffffffb5')
            body.addColorStop(0.4, '#ffffff30')
            body.addColorStop(0.78, '#ffffff00')
            body.addColorStop(0.95, '#19234330')
            body.addColorStop(1, '#ffffff70')
            ctx.fillStyle = color
            ctx.fillRect(
                -100,
                -100,
                200,
                200,
            )
            ctx.fillStyle = body
            ctx.fillRect(
                -100,
                -100,
                200,
                200,
            )
            ctx.globalCompositeOperation = 'overlay'
            ctx.globalAlpha = 0.7
            ctx.drawImage(
                lens,
                -96,
                -96,
            )
            ctx.globalCompositeOperation = 'source-over'
            ctx.globalAlpha = 1
            glow(
                ctx,
                -24,
                -29,
                47,
                '#ffffff73',
            )
            glow(
                ctx,
                29,
                83,
                84,
                '#ffffff3d',
            )
            ctx.strokeStyle = '#ffffff55'
            ctx.lineWidth = 1.8
            ctx.stroke()
        },
    )

export const haloTexture = (color: string): TextureInput =>
    texture(
        480,
        480,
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
                68,
                0,
                circle,
            )
            ctx.strokeStyle = `${color}62`
            ctx.lineWidth = 1.55
            ctx.stroke()
        },
    )

export const orbitTexture = (): TextureInput =>
    texture(
        512,
        512,
        ctx => {
            const spectrum = ['#ff9666', '#ffe783', '#4bf4dc', '#76aaff', '#caa2ff', '#ff81ad']
            const ring = ctx.createConicGradient(
                0,
                0,
                0,
            )
            spectrum.forEach((color, index) => ring.addColorStop(index / spectrum.length, color))
            ring.addColorStop(1, spectrum[0])
            ctx.beginPath()
            ctx.arc(
                0,
                0,
                200,
                0,
                circle,
            )
            ctx.strokeStyle = ring
            ctx.lineWidth = 4
            ctx.shadowColor = '#ebdeff99'
            ctx.shadowBlur = 8
            ctx.stroke()
            ctx.shadowBlur = 0
            ctx.beginPath()
            ctx.arc(
                0,
                0,
                218,
                0,
                circle,
            )
            ctx.lineWidth = 1.5
            ctx.globalAlpha = 0.34
            ctx.stroke()
            ctx.globalAlpha = 1

            for (const color of spectrum) {
                glow(
                    ctx,
                    200,
                    0,
                    41,
                    `${color}96`,
                )
                glow(
                    ctx,
                    200,
                    0,
                    15,
                    color,
                )
                glow(
                    ctx,
                    200,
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

export const labelTexture = (
    text: string,
    dark: boolean,
): TextureInput =>
    texture(
        768,
        128,
        ctx => {
            ctx.font = '500 66px Inter, system-ui, sans-serif'
            ctx.textAlign = 'center'
            ctx.textBaseline = 'middle'
            ctx.fillStyle = dark ? '#f1f4ff' : '#323946'
            ctx.shadowColor = dark ? '#131821ee' : '#ffffff'
            ctx.shadowBlur = 10
            ctx.fillText(
                text,
                0,
                3,
                740,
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
