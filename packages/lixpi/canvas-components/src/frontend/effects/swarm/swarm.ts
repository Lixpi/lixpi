import {
    type CanvasDrawingContext,
    type CanvasExtension,
} from '@lixpi/canvas-engine/frontend/runtime'
import {
    type CanvasLayer,
    type MeshData,
    type ResourceHandle,
} from '@lixpi/canvas-engine/frontend/rendering'
import {
    type Dispose,
} from '@lixpi/canvas-engine/shared'
import { documentTheme } from '@lixpi/themes/browser'
import { createCanvasDefaultsFromPreset } from '../../theme/light-theme.ts'
import {
    connectionPoint,
    createRibbon,
    haloRing,
    leaderRing,
    prepareSwarm,
    sparkPosition,
    swarmDuration,
    swarmFrame,
    traceRibbon,
    type SwarmOptions,
    type SwarmLink,
    type SwarmSequence,
} from './swarm-geometry.ts'
import {
    briefSize,
    briefTexture,
    resultLayers,
    resultTexture,
} from './swarm-results.ts'
import {
    createRipple,
    rippleMotion,
} from './swarm-ripples.ts'
import {
    atmosphereTexture,
    decodeIcon,
    haloTexture,
    iconScale,
    iconTexture,
    linkTexture,
    orbitTexture,
    rimTexture,
    sparkTexture,
} from './swarm-textures.ts'

type Group = ResourceHandle<'group'>
const square = (side: number) => ({
    x: side,
    y: side,
})

// One textured quad, drawn at different sizes by the engine's group transform.
const quad: MeshData = {
    positions: new Float32Array([-0.5, -0.5, 0.5, -0.5, 0.5, 0.5, -0.5, 0.5]),
    uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
    indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
    version: 0,
}

const createSwarmGraphics = (
    context: CanvasDrawingContext,
    document: Document,
    sequence: SwarmSequence,
    icons: HTMLImageElement[],
) => {
    const {
        resources,
        layers,
    } = context
    const isDark = () => document.documentElement.dataset.theme !== 'light'
    const group = (layer: CanvasLayer | Group) =>
        resources.createGroup({
            layer,
            space: 'screen',
        })
    const stage = group(layers.media)
    const sprite = (
        parent: Group,
        texture: ResourceHandle<'texture'>,
    ) => {
        const container = group(parent)
        resources.createMesh(
            container,
            quad,
            texture,
        )

        return container
    }

    const atmosphere = sprite(
        stage,
        resources.createTexture(
            atmosphereTexture(),
        ),
    )
    resources.updateGroup(
        atmosphere,
        { scale: {
            x: 1280,
            y: 1024,
        } },
    )

    const lines = group(stage)
    const lights = group(stage)
    const bodies = group(stage)
    const ripples: {
        shape: ReturnType<typeof createRipple>
        mesh: ResourceHandle<'mesh'>
    }[] = []
    const rippleSprite = (
        parent: Group,
        texture: ResourceHandle<'texture'>,
        index?: number,
    ) => {
        const container = group(parent)
        const shape = createRipple(index)
        const mesh = resources.createMesh(
            container,
            shape.mesh,
            texture,
        )
        ripples.push({
            shape,
            mesh,
        })

        return container
    }
    const ring = sprite(
        stage,
        resources.createTexture(
            orbitTexture(),
        ),
    )

    const rim = rippleSprite(
        ring,
        resources.createTexture(
            rimTexture(),
        ),
    )

    const children = sequence.children ?? []
    const providers = [
        ...sequence.agents.map((_, index) => index),
        ...children.map(child => child.agent),
    ]
    const leaders = new Set([
        0,
        ...sequence.handoffs.map(step => step.leader),
        ...children.map(child => providers[child.parent]),
    ])
    // Children share artwork and connection textures with their provider.
    const symbols = sequence.agents.map((agent, index) => {
        const ink = (isDark: boolean) => agent.ink ?? (isDark ? '#f3f5fc' : '#202431')
        const artwork = iconTexture(
            icons[index],
            ink(
                isDark(),
            ),
        )
        const mark = resources.createTexture(artwork)
        const paints = new Map<number, ResourceHandle<'texture'>>()

        for (const leader of leaders)
            paints.set(
                leader,
                resources.createTexture(
                    linkTexture(sequence.agents[leader].color, agent.color),
                ),
            )

        return {
            mark,
            paints,
            scale: iconScale(artwork.source),
            halo: resources.createTexture(
                haloTexture(agent.color),
            ),
            spark: resources.createTexture(
                sparkTexture(agent.color),
            ),
            updateTheme: () => resources.updateTexture(
                mark,
                iconTexture(
                    icons[index],
                    ink(
                        isDark(),
                    ),
                ),
            ),
        }
    })

    const createWire = (
        paint: ResourceHandle<'texture'>,
        spark?: ResourceHandle<'texture'>,
    ) => {
        const line = group(lines)
        const ribbon = createRibbon()
        const mesh = resources.createMesh(
            line,
            ribbon,
            paint,
        )
        const pulses = spark ? [sprite(line, spark), sprite(line, spark)] : []
        const pulse = spark ? sprite(lights, spark) : undefined

        return {
            line,
            ribbon,
            mesh,
            pulses,
            pulse,
        }
    }

    const createActor = (
        index: number,
        parent?: number,
    ) => {
        const body = group(bodies)
        const {
            mark,
            halo,
            scale,
            spark,
            paints,
        } = symbols[index]
        const glow = parent === undefined
            && leaders.has(index)
            ? rippleSprite(
                body,
                halo,
                index,
            )
            : sprite(body, halo)
        const icon = sprite(body, mark)
        resources.updateGroup(glow, { scale: square(haloRing.scale) })
        resources.updateGroup(
            icon,
            {
                scale: square(scale),
                alpha: sequence.agents[index].iconOpacity ?? 1,
            },
        )

        return {
            body,
            parent,
            paints,
            wire: createWire(paints.get(parent ?? 0)!, spark),
        }
    }
    const actors = sequence.agents.map((_, index) => createActor(index))

    for (const child of children)
        actors.push(
            createActor(child.agent, providers[child.parent]),
        )

    const wires = actors.map(actor => actor.wire)
    const finalLeader = sequence.handoffs.at(-1)?.leader ?? 0
    const resultTheme = () => createCanvasDefaultsFromPreset(
        documentTheme(document),
    )
    const theme = sequence.results ? resultTheme() : undefined
    const brief = theme
        && sequence.brief
        ? resources.createTexture(
            briefTexture(sequence.brief, theme),
        )
        : undefined
    const question = brief ? sprite(bodies, brief) : undefined
    const cards = theme && sequence.results ? sequence.results.map(result => {
        const body = group(bodies)
        const layers = resultLayers(result.kind)
        const texture = resources.createTexture(
            resultTexture(result, theme),
        )
        resources.createMesh(
            body,
            layers.panel,
            texture,
        )
        const figure = group(body)
        resources.createMesh(
            figure,
            layers.figure,
            texture,
        )
        const finding = group(body)
        resources.createMesh(
            finding,
            layers.finding,
            texture,
        )
        const paint = resources.createTexture(
            linkTexture(sequence.agents[finalLeader].color, result.color),
        )
        wires.push(
            createWire(paint),
        )

        return {
            body,
            reveal: (progress: number) => {
                // Show the charts before their data and open the report with its recommendation.
                const first = Math.min(1, progress / 0.74)
                const last = Math.max(0, (progress - 0.26) / 0.74)
                const graphic = result.kind === 'report' ? last : first
                resources.updateGroup(
                    figure,
                    {
                        alpha: graphic,
                        position: {
                            x: 0,
                            y: 6 * (1 - graphic),
                        },
                    },
                )
                resources.updateGroup(finding, { alpha: result.kind === 'report' ? first : last })
            },
            updateTheme: (next: ReturnType<typeof resultTheme>) => resources.updateTexture(
                texture,
                resultTexture(result, next),
            ),
        }
    }) : []

    const updateTheme = () => {
        for (const symbol of symbols)
            symbol.updateTheme()

        if (cards.length) {
            const next = resultTheme()

            if (
                brief
                && sequence.brief
            )
                resources.updateTexture(
                    brief,
                    briefTexture(sequence.brief, next),
                )

            for (const card of cards)
                card.updateTheme(next)
        }
    }

    return {
        stage,
        atmosphere,
        question,
        updateTheme,
        cards,
        wires,
        ring,
        rim,
        ripples,
        actors,
    }
}

class SwarmPlayback {
    private readonly graphics: ReturnType<typeof createSwarmGraphics>
    private readonly reduced: MediaQueryList
    private readonly theme: MutationObserver
    private readonly duration: number
    private readonly settled: ReturnType<typeof swarmFrame>
    private previous?: ReturnType<typeof swarmFrame>
    private stop?: Dispose
    private zoom = 0
    private resultZoom = 0
    private center = {
        x: 0,
        y: 0,
    }
    private time = 0

    constructor(
        private readonly context: CanvasDrawingContext,
        private readonly document: Document,
        private readonly sequence: SwarmSequence,
        icons: HTMLImageElement[],
    ) {
        const { signal } = context
        this.graphics = createSwarmGraphics(
            context,
            document,
            sequence,
            icons,
        )
        this.duration = swarmDuration(sequence)
        this.settled = swarmFrame(sequence, this.duration)
        const view = document.defaultView!
        this.reduced = view.matchMedia('(prefers-reduced-motion: reduce)')
        this.theme = new MutationObserver(this.graphics.updateTheme)
        this.theme.observe(document.documentElement, { attributeFilter: ['data-theme', 'data-color-theme'] })
        this.reduced.addEventListener(
            'change',
            this.sync,
            { signal },
        )
        document.addEventListener(
            'visibilitychange',
            this.sync,
            { signal },
        )
        context.subscribeView(({ screenBounds: {
            width,
            height,
        } }) => {
            this.previous = undefined
            // CanvasController clamps hidden surfaces to a single pixel.
            this.zoom = width <= 1
                || height <= 1
                ? 0
                : Math.min(width / 1110, height / 744)
            this.center = {
                x: width / 2,
                y: height / 2,
            }
            this.resultZoom = Math.min(width / 1032, height / 980)
            this.sync()
        })
    }

    private draw(
        seconds: number,
        animate = true,
    ): void {
        const {
            actors,
            ring,
        } = this.graphics
        const { resources } = this.context
        const {
            previous,
            zoom,
        } = this
        const frame = seconds >= this.duration ? this.settled : swarmFrame(this.sequence, seconds)

        if (previous !== frame) {
            const {
                question,
                atmosphere,
            } = this.graphics

            // Frame the full-height previews before drawing their connectors.
            if (frame.reframe !== previous?.reframe) {
                const scale = zoom + (this.resultZoom - zoom) * frame.reframe
                resources.updateGroup(
                    this.graphics.stage,
                    {
                        position: {
                            x: this.center.x - 16 * scale,
                            y: this.center.y - 6 * scale,
                        },
                        scale: square(scale),
                    },
                )
            }

            if (frame.expand !== previous?.expand)
                resources.updateGroup(atmosphere, { alpha: 1 - frame.expand })

            if (
                question
                && previous?.brief.opacity !== frame.brief.opacity
            ) {
                resources.setVisible(question, frame.brief.opacity > 0)
                resources.updateGroup(
                    question,
                    {
                        position: frame.brief.position,
                        scale: briefSize,
                        alpha: frame.brief.opacity,
                    },
                )
            }

            for (const [index, actor] of actors.entries()) {
                const node = frame.nodes[index]
                const position = {
                    x: node.x,
                    y: node.y,
                }

                resources.setVisible(actor.body, node.opacity > 0)
                const before = previous?.nodes[index]

                if (
                    node.opacity > 0
                    && (before?.opacity !== node.opacity || before.radius !== node.radius || before.x !== node.x || before.y !== node.y)
                ) {
                    resources.updateGroup(
                        actor.body,
                        {
                            position,
                            scale: square(node.radius),
                            alpha: node.opacity,
                        },
                    )
                }

                if (
                    actor.parent === undefined
                    && previous?.leader !== frame.leader
                )
                    resources.setPaint(actor.wire.mesh, actor.paints.get(frame.leader)!)
            }

            for (const [index, card] of this.graphics.cards.entries()) {
                const state = frame.results[index]
                const before = previous?.results[index]
                resources.setVisible(card.body, state.opacity > 0)

                if (state.opacity <= 0)
                    continue

                if (
                    state.scale !== before?.scale
                    || state.opacity !== before.opacity
                )
                    resources.updateGroup(
                        card.body,
                        {
                            position: state.position,
                            scale: square(state.scale),
                            alpha: state.opacity,
                        },
                    )

                if (
                    !before?.opacity
                    || state.progress !== before.progress
                )
                    card.reveal(state.progress)
            }
        }

        for (const [index, wire] of this.graphics.wires.entries()) {
            const link = frame.links[index]

            if (previous === frame) {
                if (link.opacity > 0)
                    this.moveSparks(
                        wire.pulses,
                        link,
                        index,
                        seconds,
                    )

                continue
            }

            const visible = link.opacity > 0 && link.progress > 0
            resources.setVisible(wire.line, visible)

            if (wire.pulse) {
                const headVisible = link.opacity > 0 && link.progress < 1
                resources.setVisible(wire.pulse, headVisible)

                if (headVisible)
                    resources.updateGroup(
                        wire.pulse,
                        {
                            position: connectionPoint(
                                link.from,
                                link.to,
                                link.progress,
                                link.verticalWeight,
                            ),
                            scale: square(link.returning ? 68 + 40 * (1 - link.progress) : 44),
                            alpha: link.opacity * Math.min(1, (1 - link.progress) * (link.returning ? 24 : 12)),
                        },
                    )
            }

            if (!visible)
                continue

            // The moving head and the repeating sparks follow the exact ribbon,
            // including while the fan opens and the leadership changes.
            const priorLink = previous?.links[index]

            if (
                !priorLink?.opacity
                || priorLink.verticalWeight !== link.verticalWeight
                || priorLink.progress !== link.progress
                || priorLink.from.x !== link.from.x
                || priorLink.from.y !== link.from.y
                || priorLink.to.x !== link.to.x
                || priorLink.to.y !== link.to.y
            ) {
                traceRibbon(
                    wire.ribbon,
                    link.from,
                    link.to,
                    link.progress,
                    Math.max(2.8, 1.8 / zoom),
                    link.verticalWeight,
                )
                resources.updateMesh(wire.mesh, wire.ribbon)
            }

            if (previous?.links[index].opacity !== link.opacity)
                resources.updateGroup(wire.line, { alpha: link.opacity * 0.67 })

            this.moveSparks(
                wire.pulses,
                link,
                index,
                seconds,
            )
        }

        this.previous = frame
        const motion = rippleMotion(seconds, 1 - frame.ringOpacity)

        for (const {
            shape,
            mesh,
        } of this.graphics.ripples)
            if (shape.update(
                frame,
                motion,
                animate,
            ))
                resources.updateMesh(mesh, shape.mesh)

        resources.setVisible(ring, frame.ringOpacity > 0)
        resources.updateGroup(
            ring,
            {
                position: frame.orbit,
                scale: square(frame.radius * leaderRing.scale),
                rotation: motion.orbit,
                alpha: frame.ringOpacity,
            },
        )
        // The rim inherits the middle ring's position and scale only.
        resources.updateGroup(this.graphics.rim, { rotation: motion.rim - motion.orbit })
    }

    private moveSparks(
        pulses: Group[],
        link: SwarmLink,
        index: number,
        seconds: number,
    ): void {
        for (const [i, pulse] of pulses.entries()) {
            const t = sparkPosition(
                link,
                index,
                seconds,
                i,
            )
            this.context.resources.updateGroup(
                pulse,
                {
                    position: connectionPoint(
                        link.from,
                        link.to,
                        t,
                        link.verticalWeight,
                    ),
                    scale: square(48 + 5 * Math.cos(11 * seconds + index)),
                    alpha: t > link.progress ? 0 : Math.sin(t * Math.PI),
                },
            )
        }
    }

    private pause(): void {
        this.stop?.()
        this.stop = undefined
    }

    private tick = (elapsed: number): void => {
        this.time += Math.min(elapsed, 100) / 1000

        if (
            this.sequence.results
            && this.time >= this.duration
        ) {
            this.sync()

            return
        }

        this.draw(this.time)
    }

    private sync = (): void => {
        if (
            this.document.hidden
            || this.zoom <= 0
        ) {
            this.pause()

            return
        }

        if (
            this.reduced.matches
            && !this.sequence.previewMotion
        ) {
            this.pause()
            this.draw(this.duration, false)

            return
        }

        if (
            this.sequence.results
            && this.time >= this.duration
        ) {
            this.pause()
            this.draw(this.duration)

            return
        }

        this.stop ??= this.context.requestFrame(this.tick)
    }

    destroy = (): void => {
        this.pause()
        this.theme.disconnect()
    }
}

export const createSwarmExtension = async (options: SwarmOptions): Promise<CanvasExtension> => {
    const sequence = prepareSwarm(options)
    const icons = await Promise.all(
        sequence.agents.map(agent => decodeIcon(agent.icon)),
    )

    return {
        id: 'swarm',
        mount: context => new SwarmPlayback(
            context,
            context.overlayRoot.ownerDocument,
            sequence,
            icons,
        ).destroy,
    }
}
