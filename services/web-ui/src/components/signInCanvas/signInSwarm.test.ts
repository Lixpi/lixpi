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
    const gradient = () => ({ addColorStop() {} })
    vi.stubGlobal('OffscreenCanvas', class {
        constructor(readonly width: number, readonly height: number) {}
        getContext() {
            return {
                getImageData: (x: number, y: number, width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
                createConicGradient: gradient,
                createLinearGradient: gradient,
                createRadialGradient: gradient,
                fillText: text,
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
        drawIcon,
        tintIcon,
        reduced,
    }
}

const mountSwarm = async (reduceMotion = false) => {
    const {
        text,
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
        createGroup: allocate,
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
    it('leads with Lixpi, OpenAI, DeepSeek and GLM then keeps Lixpi moving on the local login canvas', async () => {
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
                if (!group.visible)
                    return []

                if (
                    group.scale.x === 23
                    || group.scale.x === 18
                )
                    return [[group.x, group.y]]

                return group.children.flatMap(childCenters)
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
            expect(centerAt(3250)).toEqual([-372, 0])

            expect(childCenters(app.stage)).toEqual([[-426, 216], [-318, 216], [-160, 175], [-160, 257]])
            expect(centerAt(3900)).toEqual([-82, -211])
            const lixpiBranch = [[-418, 279], [-318, 279], [-160, 238], [-160, 320]]
            expect(childCenters(app.stage)).toEqual(lixpiBranch)
            expect(centerAt(5800)).toEqual([-82, -211])
            const openAIBranch = [[-298, -305], [-298, -211], [-452, -252], [-452, -170], [-298, -117]]
            expect(childCenters(app.stage)).toEqual([...lixpiBranch, ...openAIBranch])
            expect(centerAt(6850)).toEqual([-82, -211])
            expect(childCenters(app.stage)).toEqual([...lixpiBranch.slice(0, 2), ...openAIBranch])

            expect(centerAt(7650)).toEqual([374, 0])
            expect(centerAt(8250)).toEqual([374, 0])
            expect(childCenters(app.stage)).toEqual([[-333, -276], [-333, -188], [-487, -229], [-487, -147], [-333, -100]])
            expect(centerAt(9050)).toEqual([374, 0])
            expect(childCenters(app.stage)).toHaveLength(3)
            expect(centerAt(9800)).toEqual([330, 180])
            expect(childCenters(app.stage)).toHaveLength(3)
            expect(centerAt(11400)).toEqual([330, 180])
            expect(childCenters(app.stage)).toEqual([])

            expect(centerAt(12100)).toEqual([-372, 0])
            expect(centerAt(13500)).toEqual(home)
            const angle = orbit.rotation
            paint.mockClear()
            expect(centerAt(13550)).toEqual(home)
            expect(orbit.rotation).not.toBe(angle)
            expect(paint).toHaveBeenCalledOnce()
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
            expect(changingBodiesAt(1500)).toEqual([[-283, 216], [-391, 216]])
            expect(changingBodiesAt(1700)).toHaveLength(2)
            expect(changingBodiesAt(4050)).toEqual([[-298, -211], [-298, -117], [-298, -305]])
            expect(changingBodiesAt(4200)).toHaveLength(2)
            expect(changingBodiesAt(6250)).toHaveLength(2)
            expect(changingBodiesAt(7850)).toHaveLength(2)
            expect(changingBodiesAt(8700)).toHaveLength(2)
            expect(changingBodiesAt(10450)).toEqual([[-402, -200], [-402, -112], [-402, -288]])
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
            const finale = step(190)
            expect(finale.at(-1).position).toEqual(home.position)
            expect(resources.createMesh).not.toHaveBeenCalled()
            expect(resources.createTexture).not.toHaveBeenCalled()
        } finally {
            destroy()
        }

        expect(step(1)).toEqual([])
    })

    it('keeps the Lixpi mark in sync with the sign-in logo when the theme changes', async () => {
        const root = document.documentElement
        const original = ['data-color-theme', 'data-theme'].map(name => [name, root.getAttribute(name)] as const)
        const {
            drawIcon,
            tintIcon,
            destroy,
        } = await mountSwarm()

        try {
            const logo = drawIcon.mock.calls[0][0]

            for (const theme of [oneDarkProMarianaTheme, lixpiLightTheme]) {
                tintIcon.mockClear()
                root.dataset.colorTheme = theme.name
                root.dataset.theme = theme.colorScheme
                await vi.waitFor(() => expect(tintIcon).toHaveBeenCalledWith(logo, theme.components.authPanel.brand.base.foreground))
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
            expect(text).not.toHaveBeenCalled()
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
            expect(resources.updateMesh).toHaveBeenCalledTimes(5)
            expect(requestFrame).not.toHaveBeenCalled()
            reduced.matches = false
            reduced.dispatchEvent(new Event('change'))
            expect(step(2)).toHaveLength(2)
        } finally {
            destroy()
        }
    })

    it('keeps the ring and sparks moving on the five settled links even without window focus', async () => {
        vi.spyOn(document, 'hasFocus').mockReturnValue(false)
        const {
            step,
            resources,
            resize,
            destroy,
        } = await mountSwarm()

        try {
            const home = step(270).at(-1)
            resources.updateMesh.mockClear()
            const held = step(200)
            expect(held).toHaveLength(200)
            expect(held.every(frame => frame.position.x === home.position.x && frame.position.y === home.position.y)).toBe(true)
            expect(held.at(-1).rotation).not.toBe(home.rotation)
            // Once settled, only the two ripple meshes change. All five
            // connectors keep their original geometry.
            expect(resources.updateMesh).toHaveBeenCalledTimes(400)
            expect(new Set(resources.updateMesh.mock.calls.map(([handle]) => handle)).size).toBe(2)

            step(1)
            const moving = resources.updateGroup.mock.calls.filter(([, transform]) => transform.rotation === undefined)
            expect(moving).toHaveLength(10)
            step(1)

            for (const [pulse, transform] of moving) {
                const next = resources.updateGroup.mock.calls.find(([group]) => group === pulse)
                expect(next?.[1].position).not.toEqual(transform.position)
            }

            resize(640)
            expect(step(1)[0].position).toEqual(home.position)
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
