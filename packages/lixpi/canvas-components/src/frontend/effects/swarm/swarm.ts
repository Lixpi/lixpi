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
    type CanvasEnginePoint,
    type Dispose,
} from '@lixpi/canvas-engine/shared'
import {
    connectionPoint,
    createRibbon,
    haloRing,
    leaderRing,
    orbitAngle,
    swarmDuration,
    swarmFrame,
    traceRibbon,
    type SwarmSequence,
} from './swarm-geometry.ts'
import {
    atmosphereTexture,
    decodeIcon,
    haloTexture,
    iconScale,
    iconTexture,
    linkTexture,
    orbitTexture,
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
    dark: boolean,
    sequence: SwarmSequence,
    icons: HTMLImageElement[],
) => {
    const {
        resources,
        layers,
    } = context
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
    const ring = sprite(
        stage,
        resources.createTexture(
            orbitTexture(),
        ),
    )

    const leaders = new Set([
        0,
        ...sequence.handoffs.map(step => step.leader),
    ])
    const actors = sequence.agents.map((agent, index) => {
        const body = group(bodies)
        const glow = sprite(
            body,
            resources.createTexture(
                haloTexture(agent.color),
            ),
        )
        const ink = (isDark: boolean) => agent.ink ?? (isDark ? '#f3f5fc' : '#202431')
        const artwork = iconTexture(
            icons[index],
            ink(dark),
        )
        const mark = resources.createTexture(artwork)
        const icon = sprite(body, mark)
        resources.updateGroup(glow, { scale: square(haloRing.scale) })
        resources.updateGroup(
            icon,
            {
                scale: square(
                    iconScale(artwork.source),
                ),
                alpha: agent.iconOpacity ?? 1,
            },
        )

        const line = group(lines)
        const paints = new Map<number, ResourceHandle<'texture'>>()

        for (const leader of leaders)
            paints.set(
                leader,
                resources.createTexture(
                    linkTexture(sequence.agents[leader].color, agent.color),
                ),
            )

        const ribbon = createRibbon()
        const mesh = resources.createMesh(
            line,
            ribbon,
            paints.get(0)!,
        )
        const spark = resources.createTexture(
            sparkTexture(agent.color),
        )
        const pulses = [sprite(line, spark), sprite(line, spark)]
        const pulse = sprite(lights, spark)

        return {
            body,
            updateTheme: (isDark: boolean) => resources.updateTexture(
                mark,
                iconTexture(
                    icons[index],
                    ink(isDark),
                ),
            ),
            paints,
            line,
            ribbon,
            mesh,
            pulses,
            pulse,
        }
    })

    return {
        stage,
        ring,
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
    private time = 0

    constructor(
        private readonly context: CanvasDrawingContext,
        private readonly document: Document,
        private readonly sequence: SwarmSequence,
        icons: HTMLImageElement[],
    ) {
        const {
            signal,
            resources,
        } = context
        const isDark = () => document.documentElement.dataset.theme !== 'light'
        this.graphics = createSwarmGraphics(
            context,
            isDark(),
            sequence,
            icons,
        )
        this.duration = swarmDuration(sequence)
        this.settled = swarmFrame(sequence, this.duration)
        const view = document.defaultView!
        this.reduced = view.matchMedia('(prefers-reduced-motion: reduce)')
        this.theme = new MutationObserver(() => {
            for (const actor of this.graphics.actors)
                actor.updateTheme(
                    isDark(),
                )
        })
        this.theme.observe(document.documentElement, { attributeFilter: ['data-theme'] })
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
            resources.updateGroup(
                this.graphics.stage,
                {
                    position: {
                        x: width / 2 - 16 * this.zoom,
                        y: height / 2 - 6 * this.zoom,
                    },
                    scale: square(this.zoom),
                },
            )
            this.sync()
        })
    }

    private draw(seconds: number): void {
        const {
            actors,
            ring,
        } = this.graphics
        const { resources } = this.context
        const {
            previous,
            zoom,
        } = this
        // The formation plays once. The orbit and sparks keep their own time.
        const frame = seconds >= this.duration ? this.settled : swarmFrame(this.sequence, seconds)

        for (const [index, actor] of actors.entries()) {
            const node = frame.nodes[index]
            const link = frame.links[index]

            if (previous === frame) {
                if (link.opacity > 0)
                    this.moveSparks(
                        actor.pulses,
                        link.from,
                        link.to,
                        index,
                        seconds,
                        link.progress,
                    )

                continue
            }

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

            if (previous?.leader !== frame.leader)
                resources.setPaint(actor.mesh, actor.paints.get(frame.leader)!)

            const visible = link.opacity > 0 && link.progress > 0
            resources.setVisible(actor.line, visible)
            resources.setVisible(actor.pulse, visible && link.progress < 1)

            if (!visible)
                continue

            // The moving head and the repeating sparks follow the exact ribbon,
            // including while the fan opens and the leadership changes.
            const priorLink = previous?.links[index]

            if (
                !priorLink?.opacity
                || priorLink.progress !== link.progress
                || priorLink.from.x !== link.from.x
                || priorLink.from.y !== link.from.y
                || priorLink.to.x !== link.to.x
                || priorLink.to.y !== link.to.y
            ) {
                traceRibbon(
                    actor.ribbon,
                    link.from,
                    link.to,
                    link.progress,
                    Math.max(2.8, 1.8 / zoom),
                )
                resources.updateMesh(actor.mesh, actor.ribbon)
            }

            if (previous?.links[index].opacity !== link.opacity)
                resources.updateGroup(actor.line, { alpha: link.opacity * 0.67 })

            if (link.progress < 1)
                resources.updateGroup(
                    actor.pulse,
                    {
                        position: connectionPoint(
                            link.from,
                            link.to,
                            link.progress,
                        ),
                        scale: square(44),
                        alpha: link.opacity * Math.min(1, (1 - link.progress) * 12),
                    },
                )

            this.moveSparks(
                actor.pulses,
                link.from,
                link.to,
                index,
                seconds,
                link.progress,
            )
        }

        this.previous = frame
        resources.updateGroup(
            ring,
            {
                position: frame.orbit,
                scale: square(frame.radius * leaderRing.scale),
                rotation: orbitAngle(seconds),
                alpha: frame.ringOpacity,
            },
        )
    }

    private moveSparks(
        pulses: Group[],
        source: CanvasEnginePoint,
        node: CanvasEnginePoint,
        index: number,
        seconds: number,
        progress: number,
    ): void {
        for (const [i, pulse] of pulses.entries()) {
            const t = (seconds * 0.39 + index * 0.213 + i * 0.5) % 1
            this.context.resources.updateGroup(
                pulse,
                {
                    position: connectionPoint(
                        source,
                        node,
                        t,
                    ),
                    scale: square(48 + 5 * Math.cos(11 * seconds + index)),
                    alpha: t > progress ? 0 : Math.sin(t * Math.PI),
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

export const createSwarmExtension = async (sequence: SwarmSequence): Promise<CanvasExtension> => {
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
