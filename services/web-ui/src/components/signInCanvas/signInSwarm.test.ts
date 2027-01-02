import {
    afterEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    CanvasController,
    type CanvasExtension,
    type CanvasView,
} from '@lixpi/canvas-engine/frontend/runtime'
import {
    lixpiLightTheme,
    oneDarkProMarianaTheme,
} from '@lixpi/themes'
import {
    claudeIcon,
    codexIcon,
    deepSeekIcon,
    geminiColorIcon,
    lixpiLogo,
    zaiIcon,
} from '@lixpi/ui-kit/svg'
import { createSignInSwarm } from './signInSwarm.ts'
import { mountSignInCanvas } from './signInCanvas.ts'

afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

const stubPainting = (reduceMotion = false) => {
    const drawIcon = vi.fn()
    const tintIcon = vi.fn()
    const text = vi.fn()
    vi.stubGlobal('Image', class {
        src = ''
        naturalWidth = 200
        naturalHeight = 150
        async decode() {}
    })
    const gradients: string[][] = []
    const gradient = () => {
        const stops: string[] = []
        gradients.push(stops)

        return { addColorStop: (_offset: number, color: string) => stops.push(color) }
    }
    vi.stubGlobal('OffscreenCanvas', class {
        constructor(readonly width: number, readonly height: number) {}
        getContext() {
            return {
                getImageData: (x: number, y: number, width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
                createConicGradient: gradient,
                createLinearGradient: gradient,
                createRadialGradient: gradient,
                font: '',
                measureText: (value: string) => ({ width: value.length * 7.5 }),
                fillText(label: string) {
                    text(label, this.font, this.fillStyle)
                },
                roundRect() {},
                moveTo() {},
                lineTo() {},
                bezierCurveTo() {},
                save() {},
                restore() {},
                fill() {},
                arc() {},
                beginPath() {},
                clip() {},
                drawImage: drawIcon,
                globalCompositeOperation: 'source-over',
                fillStyle: '',
                fillRect() {
                    if (this.globalCompositeOperation === 'source-atop')
                        tintIcon(drawIcon.mock.lastCall?.[0], this.fillStyle)
                },
                putImageData() {},
                resetTransform() {},
                rotate() {},
                scale() {},
                stroke() {},
                translate() {},
            }
        }
    })
    class MotionPreference extends EventTarget {
        matches = reduceMotion
    }
    const reduced = new MotionPreference()
    vi.stubGlobal('matchMedia', () => reduced)

    return {
        text,
        gradients,
        drawIcon,
        tintIcon,
        reduced,
    }
}

const mountSwarm = async (reduceMotion = false) => {
    const {
        text,
        gradients,
        drawIcon,
        tintIcon,
        reduced,
    } = stubPainting(reduceMotion)
    const lifetime = new AbortController()
    let tick: ((ms: number) => void) | undefined
    const requestFrame = vi.fn((callback: (ms: number) => void) => {
        tick = callback

        return () => void (tick = undefined)
    })
    const allocate = () => ({})
    const resources = {
        createTexture: vi.fn(allocate),
        updateTexture: vi.fn(),
        createGroup: vi.fn(allocate),
        createMesh: vi.fn(allocate),
        updateMesh: vi.fn(),
        setPaint: vi.fn(),
        setVisible: vi.fn(),
        updateGroup: vi.fn(),
    }
    let resize: (width: number) => void
    const swarm = await createSignInSwarm()
    const dispose = swarm.mount({
        overlayRoot: document.createElement('div'),
        layers: { media: {} },
        signal: lifetime.signal,
        resources,
        requestFrame,
        subscribeView: (view: (value: CanvasView) => void) => {
            resize = width => view({
                screenBounds: {
                    x: 0,
                    y: 0,
                    width,
                    height: 800,
                },
                viewport: {
                    x: 0,
                    y: 0,
                    zoom: 1,
                },
            })
            resize(760)
        },
    } as unknown as Parameters<CanvasExtension['mount']>[0])

    return {
        text,
        gradients,
        drawIcon,
        tintIcon,
        resources,
        reduced,
        requestFrame,
        resize: (width: number) => resize(width),
        step: (frames: number) => {
            resources.updateGroup.mockClear()

            for (let i = 0; i < frames; i++)
                tick?.(50)

            return resources.updateGroup.mock.calls.map(([, transform]) => transform).filter(transform => transform.rotation !== undefined && transform.position)
        },
        destroy: () => {
            dispose()
            lifetime.abort()
        },
    }
}

describe('sign-in swarm', () => {
    it('leads with Lixpi, OpenAI, DeepSeek and GLM then stops on the three findings', async () => {
        stubPainting(true)
        const url = window.location.href
        window.history.replaceState(null, '', '/login')
        const install = vi.spyOn(CanvasController.prototype, 'installExtension')
        const root = document.createElement('div')
        vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 760, 800))
        const warning = vi.spyOn(console, 'warn')
        const frames = new Map<number, FrameRequestCallback>()
        let id = 0
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            frames.set(++id, callback)

            return id
        })
        vi.stubGlobal('cancelAnimationFrame', (key: number) => frames.delete(key))
        vi.stubGlobal('IntersectionObserver', class {
            constructor(private readonly notify: IntersectionObserverCallback) {}
            observe() {
                this.notify([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver)
            }
            disconnect() {}
        })
        const draw = (time: number) => {
            const pending = [...frames.values()]
            frames.clear()

            for (const callback of pending)
                callback(time)
        }
        const ctx = {
            clearRect() {},
            save() {},
            restore() {},
            setTransform() {},
            resetTransform() {},
            fillRect() {},
            imageSmoothingEnabled: true,
        }
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(((kind: string) => kind === '2d' ? ctx : null) as typeof HTMLCanvasElement.prototype.getContext)
        const dispose = mountSignInCanvas(root)

        try {
            await vi.waitFor(() => expect(install).toHaveBeenCalledOnce())
            // The test environment has no GPU. Stop at the Pixi draw boundary
            // and inspect the transforms the renderer is about to submit.
            const app = install.mock.instances[0].renderer['app']
            const paint = vi.spyOn(app, 'render').mockImplementation(() => {})
            const findOrbit = (group: typeof app.stage): typeof app.stage | undefined => {
                if (group.rotation !== 0)
                    return group

                for (const child of group.children) {
                    const orbit = findOrbit(child)

                    if (orbit)
                        return orbit
                }
            }

            // Read the child bodies at the Pixi boundary, after the canvas
            // controller has applied visibility and position changes.
            const childCenters = (group: typeof app.stage): number[][] => {
                if (
                    !group.visible
                    || !group.renderable
                )
                    return []

                if (
                    group.scale.x === 23
                    || group.scale.x === 18
                )
                    return [[group.x, group.y]]

                return group.children.flatMap(childCenters)
            }

            const visibleCards = (group: typeof app.stage): number[][] => {
                if (
                    !group.visible
                    || !group.renderable
                    || group.alpha === 0
                )
                    return []

                if (
                    ([-462, 28].includes(group.x) && group.scale.x === 1)
                    || Math.abs(group.scale.x - 0.8) < 0.001
                )
                    return [[group.x, group.y]]

                return group.children.flatMap(visibleCards)
            }

            draw(0)
            const orbit = findOrbit(app.stage)!
            let time = 0
            const centerAt = (ms: number) => {
                while (time < ms) {
                    time += 50
                    draw(time)
                }

                return [orbit.x, orbit.y]
            }

            const home = centerAt(1200)
            expect(home).toEqual([-337, 0])
            expect(childCenters(app.stage)).toEqual([])
            expect(centerAt(2200)).toEqual(home)
            expect(childCenters(app.stage)).toEqual([[-391, 188], [-283, 188], [-331, 306], [-235, 306]])
            expect(centerAt(3250)).toEqual([-372, 0])

            expect(childCenters(app.stage)).toEqual([[-426, 188], [-318, 188], [-366, 306], [-270, 306]])
            expect(centerAt(3900)).toEqual([-82, -211])
            const lixpiBranch = [[-418, 215], [-318, 215], [-366, 333], [-270, 333]]
            expect(childCenters(app.stage)).toEqual(lixpiBranch)
            expect(centerAt(4550)).toEqual([-82, -211])
            const openAIBranch = [[-298, -305], [-298, -211], [-452, -252], [-452, -170], [-298, -117]]
            expect(childCenters(app.stage)).toEqual([...lixpiBranch, ...openAIBranch])
            expect(centerAt(4950)).toEqual([-82, -211])
            expect(childCenters(app.stage)).toEqual([...lixpiBranch.slice(0, 2), ...openAIBranch])

            expect(centerAt(5500)).toEqual([374, 0])
            expect(centerAt(5650)).toEqual([374, 0])
            expect(childCenters(app.stage)).toEqual([[-333, -276], [-333, -188], [-487, -229], [-487, -147], [-333, -100]])
            expect(centerAt(5850)).toEqual([374, 0])
            expect(childCenters(app.stage)).toHaveLength(3)
            expect(centerAt(6400)).toEqual([330, 180])
            expect(childCenters(app.stage)).toHaveLength(3)
            expect(centerAt(6750)).toEqual([330, 180])
            expect(childCenters(app.stage)).toEqual([])

            expect(centerAt(7300)[0]).toBeCloseTo(-372, 0)
            expect(visibleCards(app.stage)).toEqual([])
            expect(centerAt(7700)).toEqual(home)
            expect(centerAt(8200)).toEqual([16, -8])
            centerAt(8550)
            expect(orbit.renderable).toBe(true)
            expect(visibleCards(app.stage)).toHaveLength(3)
            const radius = orbit.scale.x
            centerAt(8850)
            expect(orbit.alpha).toBe(1)
            expect(orbit.scale.x).toBeGreaterThan(0)
            expect(orbit.scale.x).toBeLessThan(radius)
            centerAt(8900)
            expect(orbit.renderable).toBe(false)
            expect(orbit.alpha).toBe(0)
            expect(orbit.scale.x).toBe(0)
            // Allow 1.1 seconds from the first stroke to the settled report.
            centerAt(9300)
            expect(visibleCards(app.stage)).toEqual([[-462, -139], [28, -139], [-462, 274]])
            const angle = orbit.rotation
            paint.mockClear()
            centerAt(15000)
            expect(orbit.rotation).toBe(angle)
            expect(paint).not.toHaveBeenCalled()
            expect(warning).not.toHaveBeenCalled()
        } finally {
            dispose()
            window.history.replaceState(null, '', url)
        }

        expect(root.querySelector('canvas')).toBeNull()
    })

    it('overlaps sibling launches and replies in different orders at both depths', async () => {
        const {
            step,
            resources,
            destroy,
        } = await mountSwarm()
        let frame = 0
        const changingBodiesAt = (ms: number) => {
            const target = ms / 50
            step(target - frame - 1)
            step(1)
            frame = target

            // Only child bodies scale below 30 while fading. Their lights
            // and the leader ring have larger, independent transforms.
            return resources.updateGroup.mock.calls
                .map(([, transform]) => transform)
                .filter(({
                    position,
                    scale,
                    alpha,
                }) => position && scale?.x < 30 && alpha > 0 && alpha < 1)
                .sort((a, b) => b.alpha - a.alpha)
                .map(body => [body.position.x, body.position.y])
        }

        try {
            expect(changingBodiesAt(1500)).toEqual([[-283, 188], [-391, 188]])
            expect(changingBodiesAt(1700)).toHaveLength(2)
            expect(changingBodiesAt(4050)).toEqual([[-298, -211], [-298, -117], [-298, -305]])
            expect(changingBodiesAt(4200)).toHaveLength(2)
            expect(changingBodiesAt(4850)).toHaveLength(2)
            expect(changingBodiesAt(5500)).toHaveLength(2)
            expect(changingBodiesAt(5800)).toHaveLength(2)
            // The parent is still moving when its last three replies start.
            const replies = changingBodiesAt(6550)
            expect(replies).toHaveLength(3)
            expect(replies.map(([x, y]) => [x - replies[0][0], Math.round(y - replies[0][1])])).toEqual([[0, 0], [0, 88], [0, -88]])
        } finally {
            destroy()
        }
    })

    it('moves the ring between agents on a normal page load and reuses the drawing resources', async () => {
        const {
            step,
            resources,
            destroy,
        } = await mountSwarm()

        try {
            resources.createMesh.mockClear()
            resources.createTexture.mockClear()
            const opening = step(24)
            expect(opening).toHaveLength(24)
            const home = opening.at(-1)
            expect(home.rotation).not.toBe(opening[0].rotation)
            resources.updateMesh.mockClear()
            step(2)
            const rings = new Set(resources.updateMesh.mock.calls.map(([handle]) => handle))
            expect(rings.size).toBe(2)
            expect(resources.updateMesh).toHaveBeenCalledTimes(4)
            const handoff = step(54)
            expect(handoff.at(-1).position).not.toEqual(home.position)
            expect(resources.updateMesh.mock.calls.some(([handle]) => !rings.has(handle))).toBe(true)
            const finale = step(340)
            expect(finale.at(-1).alpha).toBe(0)
            expect(resources.createMesh).not.toHaveBeenCalled()
            expect(resources.createTexture).not.toHaveBeenCalled()
        } finally {
            destroy()
        }

        expect(step(1)).toEqual([])
    })

    it('keeps the sign-in mark and uses regular workspace type on the results in both themes', async () => {
        const root = document.documentElement
        const original = ['data-color-theme', 'data-theme'].map(name => [name, root.getAttribute(name)] as const)
        const {
            drawIcon,
            tintIcon,
            text,
            step,
            requestFrame,
            destroy,
        } = await mountSwarm()

        try {
            step(380)
            const logo = drawIcon.mock.calls[0][0]

            for (const theme of [oneDarkProMarianaTheme, lixpiLightTheme]) {
                text.mockClear()
                tintIcon.mockClear()
                root.dataset.colorTheme = theme.name
                root.dataset.theme = theme.colorScheme
                const font = theme.typography.body.fontFamily
                await vi.waitFor(() => expect(tintIcon).toHaveBeenCalledWith(logo, theme.components.authPanel.brand.base.foreground))
                expect(text).toHaveBeenCalledWith('Literature review', `400 18px ${font}`, theme.text.body)
                expect(text).toHaveBeenCalledWith('Reranking', `400 ${theme.typography.panel.fontSize} ${font}`, theme.text.body)
                expect(text).toHaveBeenCalledWith('24 papers selected from 86 reviewed', `400 ${theme.typography.control.fontSize} ${font}`, theme.text.muted)
                expect(text.mock.calls.every(([, style]) => style.startsWith('400 ') && style.endsWith(font))).toBe(true)
                expect(requestFrame).toHaveBeenCalledOnce()
            }
        } finally {
            destroy()

            for (const [name, value] of original) {
                if (value === null)
                    root.removeAttribute(name)
                else
                    root.setAttribute(name, value)
            }
        }
    })

    it('connects the evidence, training curve and report with their original colors', async () => {
        const {
            gradients,
            text,
            destroy,
        } = await mountSwarm()

        try {
            for (const color of ['#84adff', '#54d7be', '#ffa875'])
                expect(gradients).toContainEqual(['#ff9856', '#a4a9c3', color])

            const labels = text.mock.calls.map(([label]) => label)
            expect(labels).toEqual(expect.arrayContaining([
                'Hybrid search', '11 papers · 46%', 'Reranking', '8 papers · 33%', 'Query expansion', '5 papers · 21%',
                '8 epochs · 1,000 held-out queries', 'Recall@10', 'Epoch 1', 'Epoch 8', '82%', '91%', '+9 pp',
                'MRR', '0.64', '0.76', '+0.12', 'P95 latency', '42 ms', '56 ms', '+14 ms',
                '8 pages  ·  24 citations', 'Rerank the top 50 hybrid search results.',
                'references.bib', 'query-scores.csv', 'retrieval.canvas',
            ]))
            expect(labels.join(' ')).toContain('P95 latency to 70 ms.')
            expect(labels).toContain('Research brief')
            expect(labels).toContain('Can we surface more relevant papers in the first 10 results?')
            expect(labels).toContain('60 ms limit')
            expect(labels).toEqual(expect.arrayContaining([
                'Research hypothesis', 'Experiment design', 'Candidates reranked',
                'Baseline', 'Top 10', 'Top 25', 'Top 50', 'Top 100',
                'Time left in budget', '18 ms', '15 ms', '11 ms', '4 ms', '10 ms over',
            ]))
            expect(labels).not.toContain('Source library')
            expect(labels).not.toContain('Search canvas')
        } finally {
            destroy()
        }
    })

    it('honors reduced motion on production logins and responds to preference changes', async () => {
        vi.stubEnv('DEV', false)
        const {
            text,
            drawIcon,
            tintIcon,
            resources,
            requestFrame,
            reduced,
            step,
            destroy,
        } = await mountSwarm(true)

        try {
            for (const title of ['Literature review', 'Model evaluation', 'Final report'])
                expect(text).toHaveBeenCalledWith(title, expect.any(String), expect.any(String))

            expect(drawIcon.mock.calls.map(([image]) => decodeURIComponent(image.src.split(',')[1]))).toEqual([
                lixpiLogo,
                codexIcon,
                claudeIcon,
                deepSeekIcon,
                zaiIcon,
                geminiColorIcon,
            ])
            expect(tintIcon).toHaveBeenCalledWith(drawIcon.mock.calls[5][0], 'transparent')
            expect(resources.updateGroup).toHaveBeenCalledWith(
                expect.anything(),
                expect.objectContaining({ alpha: 0.82 }),
            )
            expect(drawIcon.mock.calls[0].slice(1)).toEqual([-126, -94.5, 252, 189])
            // Reduced motion goes directly to the expanded documents, without lead or wires.
            expect(resources.updateMesh).not.toHaveBeenCalled()
            expect(resources.updateGroup).toHaveBeenCalledWith(
                expect.anything(),
                expect.objectContaining({
                    position: {
                        x: -462,
                        y: 274,
                    },
                    alpha: 1,
                }),
            )
            expect(requestFrame).not.toHaveBeenCalled()
            reduced.matches = false
            reduced.dispatchEvent(new Event('change'))
            expect(step(2)).toHaveLength(2)
        } finally {
            destroy()
        }
    })

    it('fits the brief and full report on short and narrow panels without replaying the swarm', async () => {
        vi.stubEnv('DEV', false)
        const {
            resources,
            resize,
            requestFrame,
            destroy,
        } = await mountSwarm(true)

        try {
            const stage = resources.createGroup.mock.results[0].value

            for (const width of [600, 1200]) {
                resources.updateGroup.mockClear()
                resize(width)
                const [, transform] = resources.updateGroup.mock.calls.find(([group]) => group === stage)!
                const {
                    position,
                    scale,
                } = transform
                expect(position.x - 462 * scale.x).toBeGreaterThan(0)
                expect(position.x + 494 * scale.x).toBeLessThan(width)
                expect(position.y - 448 * scale.y).toBeGreaterThan(0)
                expect(position.y + 459 * scale.y).toBeLessThan(800)
                expect(907 * scale.y).toBeGreaterThan(0.86 * Math.min(width, 800))
            }

            expect(requestFrame).not.toHaveBeenCalled()
        } finally {
            destroy()
        }
    })

    it('restores both circular meshes before releasing the last animation frame', async () => {
        const {
            resources,
            step,
            destroy,
        } = await mountSwarm()

        try {
            const rest = new Map(resources.createMesh.mock.calls.map(([, mesh]) => [mesh, mesh.positions.slice()] as const))
            step(169)
            resources.updateMesh.mockClear()
            // The wires have settled. Only the inner and outer outlines
            // still change while the report appears.
            step(1)
            const outlines = resources.updateMesh.mock.calls.map(([, mesh]) => mesh)
            expect(outlines).toHaveLength(2)

            for (const outline of outlines)
                expect(outline.positions).not.toEqual(rest.get(outline))

            step(80)
            expect(step(1)).toEqual([])

            for (const outline of outlines)
                expect(outline.positions).toEqual(rest.get(outline))
        } finally {
            destroy()
        }
    })

    it('reveals the findings without sparks and stays idle after a resize or tab change', async () => {
        const {
            step,
            resources,
            requestFrame,
            resize,
            destroy,
        } = await mountSwarm()

        try {
            step(165)
            const frames = step(100)
            expect(frames.length).toBeGreaterThan(0)
            expect(frames.length).toBeLessThan(100)
            const updates = resources.updateGroup.mock.calls.map(([, transform]) => transform)
            // Only the ring, retiring lead, brief and expanding documents move.
            expect(updates.filter(transform => transform.scale && transform.rotation === undefined)
                .every(transform => transform.scale.x <= 1 || transform.scale.x > 200 || transform.position?.x === 16)).toBe(true)
            const findings = updates.filter(transform => transform.position && !transform.scale)
            expect(findings.some(transform => transform.alpha > 0 && transform.alpha < 1)).toBe(true)
            expect(findings.at(-1)).toMatchObject({
                alpha: 1,
                position: {
                    x: 0,
                    y: 0,
                },
            })
            resources.updateMesh.mockClear()
            expect(step(200)).toEqual([])
            expect(resources.updateMesh).not.toHaveBeenCalled()
            expect(resources.updateGroup).not.toHaveBeenCalled()

            resize(1)
            resize(640)
            document.dispatchEvent(new Event('visibilitychange'))
            expect(resources.updateGroup).toHaveBeenCalledWith(
                expect.anything(),
                expect.objectContaining({
                    rotation: frames.at(-1).rotation,
                    position: frames.at(-1).position,
                }),
            )
            expect(requestFrame).toHaveBeenCalledOnce()
            expect(step(10)).toEqual([])
        } finally {
            destroy()
        }
    })

    it('pauses when the tab is hidden and cancels playback on disposal', async () => {
        const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
        const {
            step,
            destroy,
        } = await mountSwarm()

        try {
            step(74)
            hidden.mockReturnValue(true)
            document.dispatchEvent(new Event('visibilitychange'))
            expect(step(100)).toHaveLength(0)
            hidden.mockReturnValue(false)
            document.dispatchEvent(new Event('visibilitychange'))
            expect(step(4).at(-1).position).toEqual({
                x: -82,
                y: -211,
            })
        } finally {
            destroy()
        }

        document.dispatchEvent(new Event('visibilitychange'))
        expect(step(1)).toHaveLength(0)
    })

    it('pauses while collapsed and resumes from the same point', async () => {
        const {
            resize,
            step,
            destroy,
        } = await mountSwarm()

        try {
            step(74)
            resize(1)
            expect(step(60)).toEqual([])
            resize(760)
            const resumed = step(4)
            expect(resumed.at(-1).position).toEqual({
                x: -82,
                y: -211,
            })
        } finally {
            destroy()
        }
    })
})
