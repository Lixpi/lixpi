import {
    describe,
    it,
    expect,
    beforeEach,
    vi,
} from 'vitest'
import {
    select,
    selection,
} from 'd3-selection'
import { fileIcon } from '../../svg/svgIcons.ts'
import {
    createSlidingTabsSwitch,
    type SlidingTabsSwitchConfig,
} from './slidingTabsSwitch.ts'

// Keep transition behavior synchronous in happy-dom.
const makeChain = (): any => {
    const chain: any = {}

    for (const method of ['duration', 'ease', 'attr', 'style', 'tween', 'select']) {
        chain[method] = () => chain
    }

    return chain
}
;(selection.prototype as any).transition = () => makeChain()

const SVG_NS = 'http://www.w3.org/2000/svg'

type Tab = 'list' | 'grid' | 'timeline'

const tabs = [
    {
        label: 'List',
        value: 'list' as Tab,
    },
    {
        label: 'Grid',
        value: 'grid' as Tab,
    },
    {
        label: 'Timeline',
        value: 'timeline' as Tab,
    },
]

const mount = (
    selectedValue: Tab = 'list',
    onChange = vi.fn(),
    onClose = vi.fn(),
    config: Partial<SlidingTabsSwitchConfig<Tab>> = {},
) => {
    const svg = document.createElementNS(SVG_NS, 'svg') as unknown as SVGSVGElement
    document.body.appendChild(svg)
    const tabsSwitch = createSlidingTabsSwitch<Tab>(select(svg), {
        id: 'chat-tabs',
        x: 0,
        y: 0,
        width: 300,
        minTabWidth: 100,
        tabs: tabs.map((tab) => ({
            ...tab,
            closable: true,
        })),
        selectedValue,
        onChange,
        onClose,
        ...config,
    })

    return {
        svg,
        tabsSwitch,
        onChange,
        onClose,
    }
}

const tabGroups = (svg: SVGSVGElement) => Array.from(svg.querySelectorAll('.tag-pill-group'))
const closeIcons = (svg: SVGSVGElement) => Array.from(svg.querySelectorAll('.tag-pill-close'))

describe('createSlidingTabsSwitch', () => {
    it('can show an icon and a persistent close button on an artifact tab', () => {
        const {
            svg,
            onClose,
        } = mount('list', vi.fn(), vi.fn(), {
            closeVisibility: 'always',
            tabs: [
                {
                    value: 'list',
                    label: 'Chat',
                },
                {
                    value: 'grid',
                    label: 'Notes',
                    icon: fileIcon,
                    closable: true,
                    closeAriaLabel: 'Close Notes',
                },
            ],
        })
        const tab = svg.querySelector('[role="tab"][aria-label="Notes"]')!
        expect(tab.querySelector('.tag-pill-icon path')?.getAttribute('fill')).toBe(tab.querySelector('.tag-pill-label')?.getAttribute('fill'))
        const close = tab.querySelector('[aria-label="Close Notes"]')!
        expect(close.getAttribute('aria-hidden')).toBe('false')
        close.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        expect(onClose.mock.calls[0]?.[0]).toBe('grid')
    })

    it('passes the switch typography and inactive state color to its tag-pill labels', () => {
        const { svg } = mount()
        const labels = [...svg.querySelectorAll('.tag-pill-label')]
        expect(labels[0]?.getAttribute('font-size')).toBe('12')
        expect(labels[0]?.getAttribute('font-weight')).toBe('400')
        expect(labels[0]?.getAttribute('font-family')).toBe('inherit')
        expect(labels[0]?.getAttribute('fill')).toBe('#1a2744')
        expect(labels[1]?.getAttribute('fill')).toBe('rgba(49, 59, 78, 0.68)')
    })

    beforeEach(() => void (document.body.innerHTML = ''))

    it('renders tab pills through tag pills and configures accessibility roles', () => {
        const { svg } = mount()
        const group = svg.querySelector('.sliding-switch-group')!
        const optionGroups = Array.from(svg.querySelectorAll('.sliding-switch-option-group'))

        expect(group.getAttribute('role')).toBe('tablist')
        expect(tabGroups(svg)).toHaveLength(3)
        expect(optionGroups[1]!.getAttribute('role')).toBe('tab')
        expect(svg.querySelector('.tag-pill-label')?.textContent).toBe('List')
    })

    it('changes the selected tab from click and fires onChange', () => {
        const {
            svg,
            tabsSwitch,
            onChange,
        } = mount()

        tabGroups(svg)[2]!.dispatchEvent(new MouseEvent('click', { bubbles: true }))

        expect(tabsSwitch.getValue()).toBe('timeline')
        expect(onChange).toHaveBeenCalledExactlyOnceWith('timeline', 'chat-tabs')
    })

    it('forwards close actions from the pill to onClose without changing the selection', () => {
        const {
            svg,
            tabsSwitch,
            onClose,
        } = mount('list')
        tabGroups(svg)[1]!.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))
        closeIcons(svg)[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true }))

        expect(onClose).toHaveBeenCalledExactlyOnceWith(
            'grid',
            'chat-tabs',
            expect.objectContaining({
                value: 'grid',
                label: 'Grid',
            }),
        )
        expect(tabsSwitch.getValue()).toBe('list')
    })

    it('respects minimum tab width and allows programmatic value updates', () => {
        const {
            tabsSwitch,
            onChange,
        } = mount()

        expect(tabsSwitch.getContentWidth()).toBe(304)
        expect(tabsSwitch.getOuterHeight()).toBe(26)

        tabsSwitch.setValue('grid')
        expect(tabsSwitch.getValue()).toBe('grid')
        expect(onChange).not.toHaveBeenCalled()

        tabsSwitch.setValue('timeline')
        expect(tabsSwitch.getValue()).toBe('timeline')
    })

    it('forwards styling class and render/resize methods to underlying switch', () => {
        const {
            svg,
            tabsSwitch,
        } = mount('list', vi.fn(), vi.fn(), { className: 'chat-tabs-strip' })

        expect(svg.querySelector('.sliding-switch-group')?.getAttribute('class')).toContain('chat-tabs-strip')

        tabsSwitch.resize(0, 0, 350, 30)
        expect(tabsSwitch.getContentWidth()).toBe(350)
        expect(tabsSwitch.getOuterHeight()).toBe(30)

        expect(() => tabsSwitch.render()).not.toThrow()
    })

    it('keeps the shared flat indicator appearance', () => {
        const {
            svg,
            tabsSwitch,
        } = mount()

        expect(svg.querySelector('.sliding-switch-indicator')?.getAttribute('fill')).toBe('rgba(255, 255, 255, 0.72)')
        expect(svg.querySelector('.sliding-switch-indicator-inset-shadow')?.getAttribute('fill')).toBe('transparent')
        expect(tabsSwitch.getOuterHeight()).toBe(26)
    })

    it('forwards explicit shadow customization to the underlying switch', () => {
        const { tabsSwitch } = mount('list', vi.fn(), vi.fn(), {
            activeTabBoxShadow: '0 0 8px rgba(0, 0, 0, 0.25)',
            activeTabInsetShadow: {
                topColor: 'rgba(255, 255, 255, 0.8)',
                bottomColor: 'rgba(0, 0, 0, 0)',
            },
        })

        expect(tabsSwitch.getOuterHeight()).toBe(36)
    })

    it('destroys the underlying sliding switch', () => {
        const {
            svg,
            tabsSwitch,
        } = mount()

        tabsSwitch.destroy()
        expect(svg.querySelector('.sliding-switch-group')).toBeNull()
    })
})
