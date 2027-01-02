import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    adaptGentelella,
    getTheme,
    getThemeStylesheet,
    lixpiLightTheme,
    oneDarkProMarianaTheme,
    themeNames,
    themePresets,
    themeStylesheetRoles,
} from './index.ts'
import { createSharedComponentValues } from './shared/components.ts'

const leafKinds = (value: unknown, path = ''): Record<string, string> => {
    if (
        value === null
        || typeof value !== 'object'
    )
        return { [path]: typeof value }

    return Object.fromEntries(
        Object.entries(value).flatMap(([key, child]) =>
            Object.entries(leafKinds(child, path ? `${path}.${key}` : key)),
        ),
    )
}

// =============================================================================
// COMPLETE PRESET CONTRACT
// =============================================================================

describe('theme definitions', () => {
    it('gives every preset the same complete nested roles and leaf kinds', () => void expect(leafKinds(oneDarkProMarianaTheme)).toEqual(leafKinds(lixpiLightTheme)))

    it('shares geometry while keeping each preset independently owned', () => {
        expect(oneDarkProMarianaTheme.components.navigation.geometry).toEqual(lixpiLightTheme.components.navigation.geometry)
        expect(oneDarkProMarianaTheme.components.navigation.row.workspace).toEqual(lixpiLightTheme.components.navigation.row.workspace)
        expect(oneDarkProMarianaTheme.components).not.toBe(lixpiLightTheme.components)
        const first = createSharedComponentValues()
        const second = createSharedComponentValues()
        first.slidingDropdown.workspace.indicator.openBorderWidth = 99
        first.contextPreview.styles.tooltipColor = 'changed'

        expect(second.slidingDropdown.workspace.indicator.openBorderWidth).toBe(1)
        expect(second.contextPreview.styles.tooltipColor).toBe(lixpiLightTheme.components.contextPreview.styles.tooltipColor)
        expect(first.slidingDropdown.standalone.indicator.openBorderWidth).toBe(1.5)
    })
})

// =============================================================================
// PUBLIC REGISTRY AND SCSS ADAPTATION
// =============================================================================

describe('theme registry', () => {
    it('keeps the browser binding outside the registry and labels every generated Sass export', () => {
        const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as { exports: Record<string, string | {
            types: string
            sass: string
            style: string
            default: string
        }> }
        const entrypoints = Object.entries(manifest.exports).map(([name, target]) => [name, typeof target === 'string' ? target : target.default])
        const typescriptExports = entrypoints.filter(([, path]) => path.endsWith('.ts'))
        expect(typescriptExports).toEqual([
            ['.', './src/index.ts'],
            ['./browser', './src/application-theme-binding.ts'],
            ['./first-paint', './src/first-paint.ts'],
        ])
        const generatedExports = entrypoints.filter(([, path]) => path.startsWith('./dist/scss/'))
        expect(generatedExports.length).toBeGreaterThan(0)
        expect(generatedExports.every(([name]) => name.startsWith('./dist/scss'))).toBe(true)
    })

    it('derives unique names and both lookups from the registered presets', () => {
        expect(new Set(themeNames).size).toBe(themePresets.length)
        expect(Object.isFrozen(themePresets)).toBe(true)
        expect(Object.isFrozen(themeNames)).toBe(true)

        for (const theme of themePresets) {
            expect(getTheme(theme.name)).toBe(theme)
            expect(getThemeStylesheet(theme.name).theme).toBe(theme)
        }
    })

    it('rejects an unknown theme instead of falling back to another preset', () => {
        expect(() => getTheme('missing')).toThrow('Unknown theme: missing')
        expect(() => getThemeStylesheet('missing')).toThrow('Unknown theme: missing')
    })

    it('projects the same complete stylesheet role set for every preset', () => {
        const lightRoles = themeStylesheetRoles(lixpiLightTheme)
        const darkRoles = themeStylesheetRoles(oneDarkProMarianaTheme)
        expect(Object.keys(darkRoles).sort()).toEqual(Object.keys(lightRoles).sort())

        for (const theme of themePresets)
            expect(Object.keys(getThemeStylesheet(theme.name).roles).sort()).toEqual(Object.keys(lightRoles).sort())
    })

    it('uses the same Mariana colors for workspace navigation and the Gentelella sidebar', () => {
        const { components } = oneDarkProMarianaTheme
        const sidebar = adaptGentelella(oneDarkProMarianaTheme)['&']
        expect(components.navigation.row.feedback).toMatchObject({
            hoverBackground: sidebar['--sidebar-hover'],
            hoverForeground: sidebar['--sidebar-text-hover'],
            activeBackground: sidebar['--sidebar-active'],
            activeForeground: sidebar['--sidebar-text-active'],
        })
        const { menu } = components.dropdown

        for (const variant of [menu.defaults, menu.light, menu.dark]) {
            expect(variant.surfaceBackground).toBe(sidebar['--sidebar-bg'])
            expect(variant.surfaceForeground).toBe(sidebar['--sidebar-text'])
            expect(variant.itemIcon).toBe(sidebar['--sidebar-text'])
        }

        expect(menu.item.hoverBackground).toBe(sidebar['--sidebar-hover'])
        expect(menu.item.selectedBackground).toBe(sidebar['--sidebar-active'])
        expect(menu.item.hoverForeground).toBe(sidebar['--sidebar-text-hover'])
        expect(menu.item.selectedForeground).toBe(sidebar['--sidebar-text-active'])
        const { roles } = getThemeStylesheet('one-dark-pro-mariana')
        expect(roles['components-dropdown-menu-dark-surface-foreground']).toBe(roles['text-secondary'])
    })

    it('keeps the dark composer surface solid inside its shifting rim and the transcript transparent', () => {
        const {
            components,
            border,
            text,
            surface,
        } = oneDarkProMarianaTheme
        const {
            input,
            controls,
            workspace,
            references,
        } = components.composer
        expect(input.inputFloating.base).toMatchObject({
            rim: 'shifting',
            rimColor: border.default,
        })
        expect(workspace.workspaceCanvasGlobalComposer.base).toMatchObject({
            rimEffect: 'none',
            rimWidth: '1px',
            shadow: 'none',
        })
        expect(input.inputWrapper.base.background).toBe(surface.inset)
        expect(controls.sendIcon.base.fill).toBe(text.secondary)
        expect(references.picker.base.foreground).toBe(text.body)
        expect(workspace.workspaceConversationPanel.base.backgroundOpacity).toBe('0%')
        expect(workspace.workspaceConversationPanel.base.resizeHandleColor).toBe('#6b717d')
        expect(workspace.workspaceConversationPanel.base.resizeHandleWidth).toBe('1px')
        expect(lixpiLightTheme.components.composer.workspace.workspaceConversationPanel.base.resizeHandleWidth).toBe('2px')
        expect(lixpiLightTheme.components.composer.input.inputFloating.base.rim).toBe('shifting')
    })

    it('preserves Mariana sidebar labels while projecting changes from the shared theme', () => {
        expect(adaptGentelella(oneDarkProMarianaTheme)['& .nav-label']).toEqual({
            'color': '#d19a66',
            'padding-inline': '20px',
            'padding-block': '16px 4px',
            'margin': '0',
            'font-family': oneDarkProMarianaTheme.typography.body.fontFamily,
            'font-size': '14px',
            'line-height': '1.5',
            'font-weight': '500',
            'letter-spacing': 'normal',
            'text-transform': 'none',
        })
        const customTheme = structuredClone(oneDarkProMarianaTheme)
        customTheme.components.navigation.sectionHeading.base.fontSize = '17px'
        customTheme.components.navigation.sectionHeading.base.paddingInline = '24px'

        expect(adaptGentelella(customTheme)['& .nav-label']).toMatchObject({
            'font-size': '17px',
            'padding-inline': '24px',
        })
        expect(getThemeStylesheet('one-dark-pro-mariana').roles['components-navigation-section-heading-base-font-size']).toBe('14px')
    })

    it('keeps upstream Mariana CSS variables in its adapter and concrete paints in native values', () => {
        expect(oneDarkProMarianaTheme.surface.page).toBe('#282c34')
        const stylesheet = getThemeStylesheet('one-dark-pro-mariana')
        expect(stylesheet.roles.background).toBe('var(--mariana-editor-background)')
        expect(stylesheet.paletteProperties?.['--mariana-editor-background']).toBe(oneDarkProMarianaTheme.surface.page)
        expect(stylesheet.selector).toBe('[data-color-theme="one-dark-pro-mariana"]:not([data-theme="light"])')
    })
})
