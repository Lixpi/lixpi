import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    getThemeStylesheet,
    lixpiLightTheme,
    lixpiPalette,
    marianaPalette,
    oneDarkProMarianaTheme,
} from './index.ts'

const luminance = (hexColor: string): number => {
    const linearChannel = (offset: number): number => {
        const channel = Number.parseInt(
            hexColor.slice(
                offset,
                offset + 2,
            ),
            16,
        ) / 255

        return channel <= 0.04045
            ? channel / 12.92
            : ((channel + 0.055) / 1.055) ** 2.4
    }

    return 0.2126 * linearChannel(1) + 0.7152 * linearChannel(3) + 0.0722 * linearChannel(5)
}

const contrast = (colors: [string, string]): number => {
    const values = colors.map(luminance)

    return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05)
}

describe('Mariana contrast', () => {
    it('uses an orange tail and the login screen green at the head in dark mode', () => {
        const { colors } = oneDarkProMarianaTheme.components.loadingSpinner
        expect(colors[0]).toBe(marianaPalette.tangerine)
        expect(colors.at(-1)).toBe(lixpiLightTheme.components.authPanel.brandGradient[0])
    })

    it('uses the spinner head green for the dark intro robot and keeps the light robot sage green', () => {
        const role = 'components-intro-page-icon-color'
        const dark = getThemeStylesheet(oneDarkProMarianaTheme.name)
        const light = getThemeStylesheet(lixpiLightTheme.name)

        expect(dark.roles[role]).toBe(oneDarkProMarianaTheme.components.loadingSpinner.colors.at(-1))
        expect(dark.roles[role]).toBe(lixpiPalette.fernSage)
        expect(light.roles[role]).toBe(lixpiPalette.sageGreen)
    })

    it('matches or exceeds light primary button contrast on the page in both states', () => {
        const dark = oneDarkProMarianaTheme.control.button.primary
        const light = lixpiLightTheme.control.button.primary

        for (const state of ['background', 'hover'] as const) {
            expect(contrast([dark[state], oneDarkProMarianaTheme.surface.page])).toBeGreaterThanOrEqual(
                contrast([light[state], lixpiLightTheme.surface.page]),
            )
            expect(contrast([dark.foreground, dark[state]])).toBeGreaterThanOrEqual(
                contrast([light.foreground, light[state]]),
            )
        }
    })

    it('distinguishes secondary buttons from the Mariana page in both states', () => {
        const preset = oneDarkProMarianaTheme
        const { secondary } = preset.control.button

        expect(contrast([secondary.background, preset.surface.page])).toBeGreaterThan(1.2)
        expect(contrast([secondary.hover, preset.surface.page])).toBeGreaterThan(1.4)
        expect(contrast([secondary.foreground, secondary.background])).toBeGreaterThan(4.5)
        expect(contrast([secondary.foreground, secondary.hover])).toBeGreaterThan(4.5)
    })

    it('distinguishes canvas switch and title bar pill states while keeping their labels legible', () => {
        const preset = oneDarkProMarianaTheme
        const {
            actionPanel,
            slidingSwitch,
        } = preset.control
        const pill = preset.components.composer.controls.mediaModeSwitch.base

        expect(contrast([pill.background, preset.surface.page])).toBeGreaterThan(1.2)
        expect(contrast([actionPanel.background, preset.surface.page])).toBeGreaterThan(1.2)
        expect(contrast([actionPanel.hover, actionPanel.background])).toBeGreaterThan(1.2)
        expect(contrast([preset.text.muted, pill.background])).toBeGreaterThan(4.5)
        expect(contrast([preset.text.body, actionPanel.hover])).toBeGreaterThan(4.5)
        expect(contrast([slidingSwitch.indicator, slidingSwitch.track])).toBeGreaterThan(1.2)
        expect(contrast([slidingSwitch.inactive, slidingSwitch.track])).toBeGreaterThan(4.5)
        expect(contrast([slidingSwitch.hovered, slidingSwitch.track])).toBeGreaterThan(4.5)
        expect(contrast([slidingSwitch.selected, slidingSwitch.indicator])).toBeGreaterThan(4.5)
    })

    it('distinguishes sidebar hover and active rows from the resting surface', () => {
        const preset = oneDarkProMarianaTheme
        const {
            hoverBackground,
            hoverForeground,
            activeBackground,
            activeForeground,
        } = preset.components.navigation.row.feedback
        const sidebar = preset.navigation.sidebar

        expect(contrast([hoverBackground, sidebar.background])).toBeGreaterThan(1.2)
        expect(contrast([activeBackground, sidebar.background])).toBeGreaterThan(1.4)
        expect(contrast([hoverForeground, hoverBackground])).toBeGreaterThan(4.5)
        expect(contrast([activeForeground, activeBackground])).toBeGreaterThan(4.5)
    })
})
