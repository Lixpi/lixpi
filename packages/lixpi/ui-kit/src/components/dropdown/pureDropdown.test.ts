import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
    describe,
    it,
    expect,
    beforeEach,
    afterEach,
    vi,
} from 'vitest'

import { uiKitSettings } from '../../runtime-settings.ts'
import { createPureDropdown } from './index.ts'
import { createButton } from '../button/index.ts'
import { withoutLayout } from '@lixpi/test-utils'

const defaultOptions = [
    {
        title: 'Model A',
        value: 'a',
    },
    {
        title: 'Model B',
        value: 'b',
    },
]

const dropdownMixinsSource = readFileSync(
    resolve(process.cwd(), 'src/components/dropdown/_dropdown-mixins.scss'),
    'utf8',
)

const expectSourceToContain = (source: string, snippet: string, label: string): void => {
    expect(
        withoutLayout(source).includes(withoutLayout(snippet)),
        `${label} should contain:\n${snippet}`,
    ).toBe(true)
}

const createTestDropdown = () => {
    const onSelect = vi.fn()
    const dropdown = createPureDropdown({
        id: 'test-dropdown',
        selectedValue: defaultOptions[0],
        options: defaultOptions,
        onSelect,
    })

    const button = dropdown.dom.querySelector('button')!
    const firstOption = dropdown.dom.querySelector('.submenu li') as HTMLElement

    return {
        dropdown,
        onSelect,
        button,
        firstOption,
    }
}

const createModalityDropdown = () => {
    const onSelect = vi.fn()
    const options = [
        {
            title: 'Vision',
            value: 'vision',
            tags: ['image', 'vision'],
        },
        {
            title: 'Text Only',
            value: 'text',
            tags: ['text'],
        },
        {
            title: 'Multimodal',
            value: 'multi',
            tags: ['text', 'image'],
        },
    ]

    const dropdown = createPureDropdown({
        id: 'modality-dropdown',
        selectedValue: options[0],
        options,
        enableTagFilter: true,
        availableTags: ['image', 'text'],
        onSelect,
    })

    return {
        dropdown,
        onSelect,
        options,
    }
}

describe('pureDropdown — trigger alignment', () => {
    it('uses component-owned trigger alignment classes', () => {
        const {
            dropdown,
            button,
        } = createTestDropdown()
        const selectedIcon = dropdown.dom.querySelector('.selected-option-icon')!
        const stateIndicator = dropdown.dom.querySelector('.state-indicator')!

        expect(button.classList.contains('dropdown-trigger-button')).toBe(true)
        expect(selectedIcon.classList.contains('dropdown-trigger-selected-icon')).toBe(true)
        expect(stateIndicator.classList.contains('dropdown-trigger-state-indicator')).toBe(true)
    })

    it('keeps button content and icons vertically centered without utility CSS', () => {
        expectSourceToContain(
            dropdownMixinsSource,
            `.dropdown-trigger-button {
        display: flex;
        align-items: center;
        justify-content: space-between;
    }`,
            'dropdown trigger structure',
        )
        expectSourceToContain(
            dropdownMixinsSource,
            `.dropdown-trigger-selected-icon,
    .dropdown-trigger-state-indicator {
        display: flex;
        align-items: center;
    }`,
            'dropdown icon structure',
        )
    })
})

describe('pureDropdown — portaled popovers', () => {
    beforeEach(() => void (document.body.innerHTML = ''))

    afterEach(() => void (document.body.innerHTML = ''))

    it('mounts a caller-classified popover on the document body with viewport positioning enabled', () => {
        const dropdown = createPureDropdown({
            id: 'portaled-dropdown',
            selectedValue: defaultOptions[0],
            options: defaultOptions,
            mountToBody: true,
            disableAutoPositioning: false,
            popoverClassName: 'ai-prompt-model-selector-popover',
            onSelect: vi.fn(),
        })

        const popover = document.body.querySelector('.dropdown-menu-popover') as HTMLElement

        expect(popover).not.toBeNull()
        expect(popover.classList.contains('ai-prompt-model-selector-popover')).toBe(true)
        expect(popover.classList.contains('static-position')).toBe(false)
        expect(dropdown.dom.contains(popover)).toBe(false)

        dropdown.destroy()
        expect(document.body.querySelector('.ai-prompt-model-selector-popover')).toBeNull()
    })
})

describe('pureDropdown custom triggers and keyboard access', () => {
    afterEach(() => void (document.body.innerHTML = ''))

    it('keeps custom trigger content after selection, updates and errors', () => {
        const avatar = document.createElement('span')
        avatar.textContent = 'A'
        const onSelect = vi.fn()
        const dropdown = createPureDropdown({
            id: 'account',
            selectedValue: { title: '' },
            options: defaultOptions,
            triggerContent: avatar,
            triggerLabel: 'Account',
            mountToBody: true,
            onSelect,
        })
        document.body.appendChild(dropdown.dom)
        const button = dropdown.dom.querySelector('button')!
        expect(button.getAttribute('aria-label')).toBe('Account')
        expect(button.type).toBe('button')
        expect(button.contains(avatar)).toBe(true)
        avatar.dispatchEvent(new MouseEvent('click', {
            bubbles: true,
            cancelable: true,
        }))
        expect(dropdown.dom.classList.contains('dropdown-open')).toBe(true)
        expect(button.getAttribute('aria-expanded')).toBe('true')
        document.querySelector<HTMLElement>('#dropdown-menu-account [role="menuitem"]')!.click()
        expect(onSelect).toHaveBeenCalledWith(defaultOptions[0])
        dropdown.update(defaultOptions[1])
        expect(button.textContent).toBe('A')
        expect(button.contains(avatar)).toBe(true)
        dropdown.setErrorState({ title: 'Please retry' })
        expect(button.querySelector('[role="status"]')?.textContent).toBe('Please retry')
        dropdown.setErrorState()
        expect(button.textContent).toBe('A')
        dropdown.destroy()
        avatar.click()
        expect(button.getAttribute('aria-expanded')).toBe('false')
        expect(document.querySelector('#dropdown-menu-account')).toBeNull()
    })

    it('uses a caller-owned shared button and releases it with its original attributes', () => {
        const trigger = createButton({
            label: 'Model A',
            ariaLabel: 'Original label',
            size: 'xxx-small',
        })
        const button = trigger.element
        const onSelect = vi.fn()
        const dropdown = createPureDropdown({
            id: 'shared-trigger',
            selectedValue: defaultOptions[0],
            options: defaultOptions,
            triggerButton: button,
            triggerLabel: 'Model routing policy',
            mountToBody: true,
            onSelect,
        })

        try {
            document.body.append(dropdown.dom)
            expect(Array.from(dropdown.dom.querySelectorAll('button'))).toEqual([button])
            expect(button.className).toBe('button')
            expect(button.dataset.size).toBe('xxx-small')
            expect(button.getAttribute('aria-label')).toBe('Model routing policy')
            expect(button.getAttribute('aria-controls')).toBe('dropdown-menu-shared-trigger')
            const press = (target: HTMLElement, key: string) => target.dispatchEvent(new KeyboardEvent('keydown', {
                key,
                bubbles: true,
                cancelable: true,
            }))
            const option = document.querySelector<HTMLElement>('#dropdown-menu-shared-trigger [role="menuitem"]')!

            trigger.setDisabled(true)
            press(button, 'ArrowDown')
            button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
            expect(button.getAttribute('aria-expanded')).toBe('false')

            trigger.setDisabled(false)
            press(button, 'ArrowDown')
            expect(document.activeElement).toBe(option)
            press(option, 'Enter')
            expect(onSelect).toHaveBeenCalledExactlyOnceWith(defaultOptions[0])
            expect(document.activeElement).toBe(button)
            trigger.setLabel('Caller label')
            dropdown.update(defaultOptions[1])
            expect(button.textContent).toBe('Caller label')
            dropdown.destroy()
            expect(button.getAttribute('aria-label')).toBe('Original label')
            expect(button.getAttribute('aria-haspopup')).toBeNull()
            expect(button.getAttribute('aria-controls')).toBeNull()
            expect(button.getAttribute('aria-expanded')).toBeNull()
            const mousedown = new MouseEvent('mousedown', { cancelable: true })
            button.dispatchEvent(mousedown)
            expect(mousedown.defaultPrevented).toBe(false)
            press(button, 'ArrowDown')
            expect(document.querySelector('#dropdown-menu-shared-trigger')).toBeNull()
        } finally {
            dropdown.destroy()
            trigger.destroy()
        }
    })

    it('navigates and selects portaled options, and dismisses with Escape or Tab', () => {
        const onSelect = vi.fn()
        const dropdown = createPureDropdown({
            id: 'keyboard',
            selectedValue: defaultOptions[0],
            options: defaultOptions,
            mountToBody: true,
            onSelect,
        })
        document.body.appendChild(dropdown.dom)
        const button = dropdown.dom.querySelector('button')!
        const items = document.querySelectorAll<HTMLElement>('#dropdown-menu-keyboard [role="menuitem"]')
        const press = (target: Element, key: string) => target.dispatchEvent(new KeyboardEvent('keydown', {
            key,
            bubbles: true,
            cancelable: true,
        }))
        button.focus()
        press(button, 'Enter')
        expect(document.activeElement).toBe(items[0])
        press(items[0], 'ArrowDown')
        expect(document.activeElement).toBe(items[1])
        press(items[1], 'ArrowDown')
        expect(document.activeElement).toBe(items[0])
        press(items[0], 'End')
        expect(document.activeElement).toBe(items[1])
        press(items[1], 'Home')
        expect(document.activeElement).toBe(items[0])
        press(items[0], 'ArrowUp')
        expect(document.activeElement).toBe(items[1])
        press(items[1], ' ')
        expect(onSelect).toHaveBeenCalledExactlyOnceWith(defaultOptions[1])
        expect(document.activeElement).toBe(button)
        expect(button.getAttribute('aria-expanded')).toBe('false')
        press(button, 'ArrowUp')
        expect(document.activeElement).toBe(items[1])
        press(items[1], 'Escape')
        expect(document.activeElement).toBe(button)
        expect(button.getAttribute('aria-expanded')).toBe('false')
        press(button, 'ArrowDown')
        press(items[0], 'Tab')
        expect(button.getAttribute('aria-expanded')).toBe('false')
        expect(onSelect).toHaveBeenCalledOnce()
        dropdown.destroy()
    })
})

describe('pureDropdown — outside click behavior', () => {
    let addEventListenerSpy: ReturnType<typeof vi.spyOn>
    let removeEventListenerSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
        document.body.innerHTML = ''
        addEventListenerSpy = vi.spyOn(document, 'addEventListener')
        removeEventListenerSpy = vi.spyOn(document, 'removeEventListener')
    })

    afterEach(() => {
        addEventListenerSpy.mockRestore()
        removeEventListenerSpy.mockRestore()
        document.body.innerHTML = ''
    })

    it('closes on document mousedown outside the dropdown', () => {
        const {
            dropdown,
            button,
        } = createTestDropdown()
        document.body.appendChild(dropdown.dom)

        button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        expect(dropdown.dom.classList.contains('dropdown-open')).toBe(true)

        const outside = document.createElement('div')
        document.body.appendChild(outside)
        outside.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))

        expect(dropdown.dom.classList.contains('dropdown-open')).toBe(false)
    })

    it('does not close when mousedown target is inside the dropdown', () => {
        const {
            dropdown,
            button,
            firstOption,
        } = createTestDropdown()
        document.body.appendChild(dropdown.dom)

        button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        expect(dropdown.dom.classList.contains('dropdown-open')).toBe(true)

        button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
        firstOption.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))

        expect(dropdown.dom.classList.contains('dropdown-open')).toBe(true)
    })

    it('keeps the dropdown open/closed lifecycle in sync with infoBubble state', () => {
        const { dropdown } = createTestDropdown()

        dropdown.dom.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        expect(dropdown.dom.classList.contains('dropdown-open')).toBe(true)

        dropdown.dom.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        expect(dropdown.dom.classList.contains('dropdown-open')).toBe(false)
    })

    it('registers a mousedown listener on create and removes it on destroy', () => {
        const { dropdown } = createTestDropdown()

        expect(addEventListenerSpy).toHaveBeenCalledWith('mousedown', expect.any(Function), true)

        dropdown.destroy()

        expect(removeEventListenerSpy).toHaveBeenCalledWith('mousedown', expect.any(Function), true)
    })
})

describe('pureDropdown — selection and API updates', () => {
    it('updates selected option, closes dropdown, and notifies parent callback on click', () => {
        const {
            dropdown,
            onSelect,
        } = createTestDropdown()
        document.body.appendChild(dropdown.dom)

        const trigger = dropdown.dom.querySelector('button') as HTMLButtonElement
        const optionItems = dropdown.dom.querySelectorAll('.submenu li')

        trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        optionItems[1].dispatchEvent(new MouseEvent('click', { bubbles: true }))

        const title = dropdown.dom.querySelector('.title')
        expect(title?.textContent).toBe('Model B')
        expect(onSelect).toHaveBeenCalledTimes(1)
        expect(onSelect).toHaveBeenCalledWith(defaultOptions[1])
        expect(dropdown.dom.classList.contains('dropdown-open')).toBe(false)
    })

    it('updates selected display from public update()', () => {
        const { dropdown } = createTestDropdown()

        const title = dropdown.dom.querySelector('.title') as HTMLElement
        expect(title.textContent).toBe('Model A')

        dropdown.update(defaultOptions[1])

        expect(title.textContent).toBe('Model B')
        expect(dropdown.dom.querySelector('button')?.getAttribute('aria-label')).toBe('Model B')
    })

    it('replaces options and selected value via setOptions()', () => {
        const previousModalityFilter = uiKitSettings.modelSelectorDropdown.useModalityFilter
        uiKitSettings.modelSelectorDropdown.useModalityFilter = true

        try {
            const { dropdown } = createModalityDropdown()
            const replacementOptions = [
                {
                    title: 'Text 2',
                    value: 'text-2',
                    tags: ['text'],
                },
                {
                    title: 'Image 2',
                    value: 'image-2',
                    tags: ['image'],
                },
                {
                    title: 'Video 2',
                    value: 'video-2',
                    tags: ['video'],
                },
            ]

            dropdown.setOptions({
                options: replacementOptions,
                availableTags: ['video'],
                selectedValue: replacementOptions[2],
            })

            const title = dropdown.dom.querySelector('.title') as HTMLElement
            const optionItems = dropdown.dom.querySelectorAll('.submenu li')

            expect(optionItems).toHaveLength(replacementOptions.length)
            expect(title.textContent).toBe('Video 2')
        } finally {
            uiKitSettings.modelSelectorDropdown.useModalityFilter = previousModalityFilter
        }
    })
})

describe('pureDropdown — modality filter flag', () => {
    const previousModalityFilter = uiKitSettings.modelSelectorDropdown.useModalityFilter

    beforeEach(() => {
        uiKitSettings.modelSelectorDropdown.useModalityFilter = false
        document.body.innerHTML = ''
    })

    afterEach(() => {
        uiKitSettings.modelSelectorDropdown.useModalityFilter = previousModalityFilter
        document.body.innerHTML = ''
    })

    it('does not render tag filter UI when global modality filter flag is off', () => {
        const { dropdown } = createModalityDropdown()
        document.body.appendChild(dropdown.dom)

        expect(dropdown.dom.querySelector('.tag-filter')).toBeNull()
        expect(dropdown.dom.querySelectorAll('.tag-filter-item')).toHaveLength(0)
    })
})

describe('pureDropdown — modality filter behavior', () => {
    const previousModalityFilter = uiKitSettings.modelSelectorDropdown.useModalityFilter

    beforeEach(() => {
        uiKitSettings.modelSelectorDropdown.useModalityFilter = true
        document.body.innerHTML = ''
    })

    afterEach(() => {
        uiKitSettings.modelSelectorDropdown.useModalityFilter = previousModalityFilter
        document.body.innerHTML = ''
    })

    it('renders modality filter controls when enabled', () => {
        const {
            dropdown,
            options,
        } = createModalityDropdown()
        document.body.appendChild(dropdown.dom)

        expect(dropdown.dom.querySelector('.tag-filter')).not.toBeNull()
        expect(dropdown.dom.querySelectorAll('.tag-filter-item')).toHaveLength(2)

        const submenu = dropdown.dom.querySelector('.submenu')!
        expect(submenu.querySelectorAll('li')).toHaveLength(options.length)
    })

    it('filters options when tags are toggled', () => {
        const {
            dropdown,
            options,
        } = createModalityDropdown()
        document.body.appendChild(dropdown.dom)

        const imageTag = dropdown.dom.querySelector<HTMLElement>('.tag-filter-item[data-tag="image"]')!
        imageTag.click()

        const filteredOptions = dropdown.dom.querySelectorAll('.submenu li')
        expect(filteredOptions).toHaveLength(2)
        expect(filteredOptions[0].textContent).toContain('Vision')
        expect(filteredOptions[1].textContent).toContain('Multimodal')

        const textTag = dropdown.dom.querySelector<HTMLElement>('.tag-filter-item[data-tag="text"]')!
        textTag.click()

        const textFilteredOptions = dropdown.dom.querySelectorAll('.submenu li')
        expect(textFilteredOptions).toHaveLength(1)
        expect(textFilteredOptions[0].textContent).toContain('Multimodal')
    })

    it('adds and removes click feedback class on tag controls', () => {
        vi.useFakeTimers()

        try {
            const { dropdown } = createModalityDropdown()
            document.body.appendChild(dropdown.dom)

            const imageTag = dropdown.dom.querySelector<HTMLElement>('.tag-filter-item[data-tag="image"]')!
            imageTag.click()

            expect(imageTag.classList.contains('click-feedback')).toBe(true)

            vi.advanceTimersByTime(151)
            expect(imageTag.classList.contains('click-feedback')).toBe(false)
        } finally {
            vi.useRealTimers()
        }
    })
})

describe('pureDropdown — wheel behavior', () => {
    let list: HTMLUListElement
    let dropdownDom: HTMLElement

    beforeEach(() => {
        const { dropdown } = createTestDropdown()
        dropdownDom = dropdown.dom
        list = dropdownDom.querySelector('.submenu') as HTMLUListElement
        document.body.appendChild(dropdownDom)
        Object.defineProperty(list, 'clientHeight', {
            configurable: true,
            value: 200,
        })
        Object.defineProperty(list, 'scrollHeight', {
            configurable: true,
            value: 200,
        })
        Object.defineProperty(list, 'scrollTop', {
            configurable: true,
            value: 0,
            writable: true,
        })
    })

    afterEach(() => void (document.body.innerHTML = ''))

    it('stops propagation only when dropdown can actually scroll in that direction', () => {
        const wheelDownEvent = new WheelEvent('wheel', {
            bubbles: true,
            deltaY: 120,
        })
        const stopSpy = vi.spyOn(wheelDownEvent, 'stopPropagation')

        list.dispatchEvent(wheelDownEvent)
        expect(stopSpy).not.toHaveBeenCalled()

        Object.defineProperty(list, 'scrollHeight', {
            configurable: true,
            value: 400,
        })

        const wheelToScrollEvent = new WheelEvent('wheel', {
            bubbles: true,
            deltaY: 120,
        })
        const canScrollStopSpy = vi.spyOn(wheelToScrollEvent, 'stopPropagation')
        list.dispatchEvent(wheelToScrollEvent)
        expect(canScrollStopSpy).toHaveBeenCalled()

        list.scrollTop = 400
        const wheelAtBottomEvent = new WheelEvent('wheel', {
            bubbles: true,
            deltaY: 120,
        })
        const atBottomStopSpy = vi.spyOn(wheelAtBottomEvent, 'stopPropagation')
        list.dispatchEvent(wheelAtBottomEvent)
        expect(atBottomStopSpy).not.toHaveBeenCalled()
    })

    it('prevents default on ctrl-wheel zoom events', () => {
        const wheelEvent = new WheelEvent('wheel', {
            bubbles: true,
            cancelable: true,
            deltaY: 120,
        })
        Object.defineProperty(wheelEvent, 'ctrlKey', {
            configurable: true,
            value: true,
        })
        const preventSpy = vi.spyOn(wheelEvent, 'preventDefault')

        list.dispatchEvent(wheelEvent)

        expect(preventSpy).toHaveBeenCalled()
    })
})

describe('pureDropdown — error state', () => {
    it('shows fallback error title and color, then restores selected value when cleared', () => {
        const { dropdown } = createTestDropdown()
        const title = dropdown.dom.querySelector('.title') as HTMLElement

        dropdown.setErrorState({ enabled: true })

        expect(dropdown.dom.classList.contains('dropdown-error-state')).toBe(true)
        expect(title.textContent).toBe(uiKitSettings.dropdown.errorState.fallbackTitle)
        expect(title.style.color).toBe(uiKitSettings.dropdown.errorState.textColor)

        dropdown.setErrorState(undefined)

        expect(dropdown.dom.classList.contains('dropdown-error-state')).toBe(false)
        expect(title.textContent).toBe('Model A')
    })

    it('uses custom title and text color when provided', () => {
        const { dropdown } = createTestDropdown()
        const title = dropdown.dom.querySelector('.title') as HTMLElement

        dropdown.setErrorState({
            enabled: true,
            title: 'Custom error',
            textColor: 'rgb(1, 2, 3)',
        })

        expect(title.textContent).toBe('Custom error')
        expect(title.style.color).toBe('rgb(1, 2, 3)')
    })

    it('treats enabled: false as inactive and keeps showing the selected value', () => {
        const { dropdown } = createTestDropdown()
        const title = dropdown.dom.querySelector('.title') as HTMLElement

        dropdown.setErrorState({
            enabled: false,
            title: 'Should not show',
        })

        expect(dropdown.dom.classList.contains('dropdown-error-state')).toBe(false)
        expect(title.textContent).toBe('Model A')
    })
})

describe('pureDropdown — icon rendering', () => {
    const iconOptions = [
        {
            title: 'Red',
            value: 'red',
            icon: '<svg></svg>',
            color: 'red',
        },
        {
            title: 'Blue',
            value: 'blue',
            icon: '<svg></svg>',
            color: 'blue',
        },
    ]

    it('injects the option color into selected and list icons by default', () => {
        const onSelect = vi.fn()
        const dropdown = createPureDropdown({
            id: 'icon-dropdown',
            selectedValue: iconOptions[0],
            options: iconOptions,
            onSelect,
        })

        const selectedIcon = dropdown.dom.querySelector('.selected-option-icon')!
        expect(selectedIcon.innerHTML).toContain('style="fill: red"')

        const optionIconSpan = dropdown.dom.querySelector('.submenu li span')!
        expect(optionIconSpan.innerHTML).toContain('style="fill: red"')
    })

    it('skips color injection when ignoreColorValues flags are set', () => {
        const onSelect = vi.fn()
        const dropdown = createPureDropdown({
            id: 'icon-dropdown-no-color',
            selectedValue: iconOptions[0],
            options: iconOptions,
            ignoreColorValuesForSelectedValue: true,
            ignoreColorValuesForOptions: true,
            onSelect,
        })

        const selectedIcon = dropdown.dom.querySelector('.selected-option-icon')!
        expect(selectedIcon.innerHTML).not.toContain('style=')

        const optionIconSpan = dropdown.dom.querySelector('.submenu li span')!
        expect(optionIconSpan.innerHTML).not.toContain('style=')
    })

    it('omits selected-value icon and title rendering when disabled', () => {
        const onSelect = vi.fn()
        const dropdown = createPureDropdown({
            id: 'icon-dropdown-disabled',
            selectedValue: iconOptions[0],
            options: iconOptions,
            renderIconForSelectedValue: false,
            renderTitleForSelectedValue: false,
            onSelect,
        })

        const selectedIcon = dropdown.dom.querySelector('.selected-option-icon')!
        const title = dropdown.dom.querySelector('.title')!
        expect(selectedIcon.innerHTML).toBe('')
        expect(title.textContent).toBe('')
    })

    it('omits option icons in the list when renderIconForOptions is disabled', () => {
        const onSelect = vi.fn()
        const dropdown = createPureDropdown({
            id: 'icon-dropdown-no-option-icons',
            selectedValue: iconOptions[0],
            options: iconOptions,
            renderIconForOptions: false,
            onSelect,
        })

        expect(dropdown.dom.querySelector('.submenu li span')).toBeNull()
    })
})

describe('pureDropdown — rerender', () => {
    it('re-renders options list and selected display on demand', () => {
        const { dropdown } = createTestDropdown()

        dropdown.setOptions({ options: [{
            title: 'Only',
            value: 'only',
        }] })
        expect(dropdown.dom.querySelectorAll('.submenu li')).toHaveLength(1)

        dropdown.rerender()

        expect(dropdown.dom.querySelectorAll('.submenu li')).toHaveLength(1)
        expect(dropdown.dom.querySelector('.title')!.textContent).toBe('Model A')
    })
})

describe('pureDropdown — mount behavior', () => {
    beforeEach(() => void (document.body.innerHTML = ''))

    afterEach(() => void (document.body.innerHTML = ''))

    it('applies configured popover box shadow via dropdown settings', () => {
        const { dropdown } = createTestDropdown()
        document.body.appendChild(dropdown.dom)

        const popover = dropdown.dom.querySelector('.dropdown-menu-popover')
        expect(popover).not.toBeNull()
        expect(popover!.style.getPropertyValue('--dropdown-popover-box-shadow')).toBe(uiKitSettings.dropdown.styles.popoverBoxShadow)
    })

    it('reads the popover box shadow from settings when the dropdown is created', () => {
        const previousShadow = uiKitSettings.dropdown.styles.popoverBoxShadow
        uiKitSettings.dropdown.styles.popoverBoxShadow = '0 0 0 4px rgba(1, 2, 3, 0.5)'

        try {
            const { dropdown } = createTestDropdown()
            document.body.appendChild(dropdown.dom)

            const popover = dropdown.dom.querySelector('.dropdown-menu-popover') as HTMLElement
            expect(popover.style.getPropertyValue('--dropdown-popover-box-shadow')).toBe('0 0 0 4px rgba(1, 2, 3, 0.5)')
        } finally {
            uiKitSettings.dropdown.styles.popoverBoxShadow = previousShadow
        }
    })

    it('mounts its popover directly in the body when mountToBody is enabled', () => {
        const onSelect = vi.fn()
        const dropdown = createPureDropdown({
            id: 'body-mount-dropdown',
            selectedValue: defaultOptions[0],
            options: defaultOptions,
            mountToBody: true,
            onSelect,
        })

        const popover = document.body.querySelector('.dropdown-menu-popover')
        expect(popover).not.toBeNull()
        expect(dropdown.dom.querySelector('.dropdown-menu-popover')).toBeNull()

        document.body.appendChild(dropdown.dom)
        dropdown.dom.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))

        expect(document.body.querySelector('.dropdown-menu-popover')).toBe(popover)
    })
})
