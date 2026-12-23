// @vitest-environment happy-dom
import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type CurrentRoute,
    type WebClientRouterService,
} from '@lixpi/web-client-service-factory'
import { Documentation } from '../documentation.ts'

// Galleries mount a marker element, so a test can see which one is on the stage.
const mounts = vi.hoisted(() => {
    const mountGallery = (
        host: HTMLElement,
        name: string,
    ) => {
        const element = document.createElement('div')
        element.dataset.gallery = name
        host.append(element)

        return {
            frames: [],
            destroy: vi.fn(() => element.remove()),
        }
    }

    type Gallery = ReturnType<typeof mountGallery>

    return {
        mountGallery,
        charts: vi.fn<(...args: Parameters<typeof mountGallery>) => Gallery | Promise<Gallery>>(mountGallery),
        blocks: (host: HTMLElement) => mountGallery(host, 'building-blocks'),
        createExample: () => {
            const inspector = document.createElement('div')
            inspector.className = 'fixture-inspector'

            return {
                frame: { inspector },
                destroy: vi.fn(),
            }
        },
    }
})

vi.mock('./browser.ts', () => ({ mountCharts: mounts.charts }))
vi.mock('../building-blocks/browser.ts', () => ({ mountBuildingBlocks: mounts.blocks }))
vi.mock('../product/page.ts', () => ({
    ProductPage: class {
        readonly frames = []
        destroy = vi.fn()
    },
}))
vi.mock('../examples/ui-kit/control-examples.ts', () => ({ createExample: mounts.createExample }))
vi.mock('../examples/ui-kit/menu-examples.ts', () => ({ createExample: mounts.createExample }))
vi.mock('../canvas-theme-editor.ts', () => ({
    CanvasThemeEditor: class {
        readonly el = document.createElement('div')
        destroy = vi.fn()
    },
}))
vi.mock('../examples/example-theme.ts', () => ({ getExampleTheme: () => ({ subscribe: () => () => undefined }) }))
vi.mock('../examples/workspace/fixture-editor.ts', () => ({ FixtureEditor: { readOnly: () => ({ destroy: vi.fn() }) } }))
vi.mock('@lixpi/canvas-components/theme', () => ({ bindCanvasTheme: () => () => undefined }))
vi.mock('@lixpi/canvas-components/workspace/settings', () => ({ createLixpiCanvasThemeFromPreset: () => ({}) }))
vi.mock('@lixpi/ui-kit/components/sliding-tabs-switch', () => ({
    createSlidingTabsSwitch: () => ({
        resize: vi.fn(),
        destroy: vi.fn(),
    }),
}))

const scrollIntoView = vi.fn()
const navigateTo = vi.fn<WebClientRouterService['navigateTo']>()
let documentation: Documentation
let publish: (route: CurrentRoute) => void

const open = (
    path: string,
    routeParams: CurrentRoute['routeParams'],
): void => void publish({
    path,
    routeParams,
    routeQuery: {},
    hash: '',
    language: '',
    isInitializationStep: false,
    shouldFetchData: false,
})

const openDomain = (domainId: string): void => void open('/domains/:domainId', { domainId })

// Publishes the route the shell last asked for, as the real router does.
const followNavigation = (): void => {
    const [path, options] = navigateTo.mock.lastCall!
    open(path, options?.params ?? {})
}

const clickEntry = (domainId: string): void => void document.querySelector<HTMLElement>(`[data-entry-id="domain:${domainId}"] p`)!.click()

const stage = (): HTMLElement => document.querySelector('.documentation-stage')!

// Waits until the stage has finished loading and holds only this gallery.
const galleryOnStage = (name: string): Promise<HTMLElement> => vi.waitFor(() => {
    const galleries = [...stage().querySelectorAll<HTMLElement>('[data-gallery]')]
    expect(stage().hasAttribute('aria-busy')).toBe(false)
    expect(galleries.map(gallery => gallery.dataset.gallery)).toEqual([name])

    return galleries[0]!
})

const rightPanel = (): HTMLElement | null => document.querySelector('.application-panel[data-side="right"]')
const rightToggle = (): HTMLElement | null => document.querySelector('.side-panel-toggle-right')
const dockWidth = (): string => stage().style.getPropertyValue('--application-panel-right-dock-width')

beforeEach(() => {
    scrollIntoView.mockClear()
    navigateTo.mockClear()
    mounts.charts.mockClear()
    HTMLElement.prototype.scrollIntoView = scrollIntoView
    const router = {
        navigateTo,
        subscribe: (subscriber: (route: CurrentRoute) => void) => {
            publish = subscriber

            return () => undefined
        },
    } as unknown as WebClientRouterService
    documentation = new Documentation(router)
    document.body.append(documentation.el)
    documentation.mount()
})

afterEach(() => {
    documentation.destroy()
    document.body.replaceChildren()
})

describe('Documentation shell', () => {
    it.each(['charts', 'charts-line', 'building-blocks'])('has no inspector, toggle or reserved width on %s', domainId => {
        openDomain(domainId)
        expect(rightPanel()).toBeNull()
        expect(rightToggle()).toBeNull()
        expect(dockWidth()).toBe('')
    })

    it('removes the inspector for a gallery and brings it back with its content afterwards', async () => {
        openDomain('button')
        expect(rightPanel()).not.toBeNull()
        expect(rightToggle()).not.toBeNull()
        await vi.waitFor(() => expect(rightPanel()!.querySelector('.fixture-inspector')).not.toBeNull())

        openDomain('charts-line')
        expect(rightPanel()).toBeNull()
        expect(rightToggle()).toBeNull()
        expect(dockWidth()).toBe('')

        openDomain('button')
        await vi.waitFor(() => expect(rightPanel()!.querySelector('.fixture-inspector')).not.toBeNull())
        expect(dockWidth()).not.toBe('0px')
    })

    it('keeps the inspector closed behind its toggle on product pages', () => {
        open('/product/:pageId', { pageId: 'capabilities' })
        expect(rightToggle()).not.toBeNull()
        expect(rightToggle()!.classList.contains('side-panel-toggle-open')).toBe(false)
        expect(dockWidth()).toBe('0px')
    })

    it('opens a chart type from its URL, reveals its row and passes the type to the gallery', async () => {
        openDomain('charts-surface')
        const row = document.querySelector<HTMLElement>('[data-entry-id="domain:charts-surface"]')!
        expect(row.classList.contains('nested-list-active')).toBe(true)
        expect(document.querySelector('[data-entry-id="domain:charts"]')!.getAttribute('aria-expanded')).toBe('true')
        expect(document.querySelector('[data-entry-id="domain:data-visualization"]')!.getAttribute('aria-expanded')).toBe('true')
        expect(scrollIntoView).toHaveBeenCalled()
        await galleryOnStage('charts-surface')
    })

    it('unfolds and folds Data Visualization without navigating', () => {
        openDomain('building-blocks')
        const branch = document.querySelector<HTMLElement>('[data-entry-id="domain:data-visualization"]')!
        expect(branch.getAttribute('aria-expanded')).toBe('false')

        clickEntry('data-visualization')
        expect(branch.getAttribute('aria-expanded')).toBe('true')

        clickEntry('data-visualization')
        expect(branch.getAttribute('aria-expanded')).toBe('false')
        expect(navigateTo).not.toHaveBeenCalled()
    })

    it('navigates to a chart type and reopens the current one from the navigation', async () => {
        openDomain('charts')
        await galleryOnStage('echarts')
        clickEntry('charts-line')
        expect(navigateTo).toHaveBeenLastCalledWith('/domains/:domainId', { params: { domainId: 'charts-line' } })

        followNavigation()
        const opened = await galleryOnStage('charts-line')
        clickEntry('charts-line')
        const reopened = await galleryOnStage('charts-line')
        expect(reopened).not.toBe(opened)
        expect(opened.isConnected).toBe(false)
    })

    it('keeps the current gallery when an earlier page finishes loading after it', async () => {
        // The first gallery stays loading until the test resolves it.
        const slowLoad = Promise.withResolvers<ReturnType<typeof mounts.mountGallery>>()
        mounts.charts.mockImplementationOnce(() => slowLoad.promise)
        openDomain('charts')
        await vi.waitFor(() => expect(mounts.charts).toHaveBeenCalledTimes(1))
        const [staleHost, staleName] = mounts.charts.mock.calls[0]!
        expect(staleName).toBe('echarts')
        expect(stage().contains(staleHost)).toBe(true)
        expect(stage().getAttribute('aria-busy')).toBe('true')

        openDomain('charts-line')
        const current = await galleryOnStage('charts-line')
        expect(staleHost.isConnected).toBe(false)

        const stale = mounts.mountGallery(staleHost, staleName)
        expect(staleHost.childElementCount).toBe(1)
        slowLoad.resolve(stale)
        await vi.waitFor(() => expect(stale.destroy).toHaveBeenCalledTimes(1))
        expect(staleHost.childElementCount).toBe(0)
        expect(await galleryOnStage('charts-line')).toBe(current)
    })

    it('keeps the existing chart and block URLs', async () => {
        open('/domains/:domainId/:exampleId', {
            domainId: 'charts',
            exampleId: 'echarts',
        })
        await galleryOnStage('echarts')
        open('/domains/:domainId/:exampleId', {
            domainId: 'building-blocks',
            exampleId: 'building-blocks',
        })
        await galleryOnStage('building-blocks')

        // Charts has one example, so it keeps its short address.
        open('/', {})
        expect(navigateTo).toHaveBeenLastCalledWith('/domains/:domainId', { params: { domainId: 'charts' } })
        followNavigation()
        await galleryOnStage('echarts')
    })

    it('returns to the example last selected on a page with several', () => {
        open('/domains/:domainId/:exampleId', {
            domainId: 'dropdowns',
            exampleId: 'ui-kit-sliding-dropdown',
        })
        openDomain('charts')
        clickEntry('dropdowns')
        expect(navigateTo).toHaveBeenLastCalledWith('/domains/:domainId/:exampleId', { params: {
            domainId: 'dropdowns',
            exampleId: 'ui-kit-sliding-dropdown',
        } })
    })
})
