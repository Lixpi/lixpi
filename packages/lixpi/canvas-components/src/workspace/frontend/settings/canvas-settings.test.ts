import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    mediaGenerationLayoutSettings,
    workspaceCollisionSettings,
    workspacePersistenceSettings,
} from '@lixpi/constants'
import {
    lixpiLightTheme,
    oneDarkProMarianaTheme,
} from '@lixpi/themes'
import { getWorkspaceLoadingPresentation } from '../loading/workspace-loading-outline.ts'
import { resolveLixpiCanvasTheme } from '../workspace/workspace-theme.ts'
import { createLixpiCanvasSettings } from './canvas-settings.ts'
import { createLixpiCanvasThemeFromPreset } from './light-theme.ts'
import { createLixpiUiSettings } from './ui-settings.ts'

describe('Lixpi canvas presets', () => {
    it('uses the API layout and persistence contracts without requiring a host theme', () => {
        const settings = createLixpiCanvasSettings()
        expect(settings.workspaceCollision).toEqual(workspaceCollisionSettings)
        expect(settings.workspacePersistence).toEqual(workspacePersistenceSettings)
        expect(settings.mediaBranchLineage.generatedMediaSize).toBe(mediaGenerationLayoutSettings.generatedMediaSize)
        expect(settings.mediaBranchLineage.marker.text).toEqual(mediaGenerationLayoutSettings.marker.text)
        expect(settings.mediaNode.generatedMediaControls.zoomScaling).toEqual(mediaGenerationLayoutSettings.generatedMediaControls.zoomScaling)
    })

    it('keeps nested overrides local to each canvas and leaves shared geometry unchanged', () => {
        const first = createLixpiCanvasSettings()
        const second = createLixpiCanvasSettings()
        const original = structuredClone(second)
        first.mediaBranchLineage.marker.text.messageFontSize += 10
        first.mediaNode.generatedMediaControls.zoomScaling.minZoom += 1
        first.canvasControls.glassBorder.materialColors.push('#000000')
        first.workspacePersistence.debounceMs += 100
        first.workspaceLoadingOutline.animationDurationMs += 100
        expect(second).toEqual(original)
        expect(createLixpiCanvasSettings()).toEqual(original)
    })

    it('preserves the light spinner and changes only color channels in dark mode', () => {
        const settings = createLixpiUiSettings()
        const original = getWorkspaceLoadingPresentation(settings).outline

        for (const preset of [lixpiLightTheme, oneDarkProMarianaTheme]) {
            const themed = resolveLixpiCanvasTheme(createLixpiCanvasThemeFromPreset(preset), settings)
            const outline = getWorkspaceLoadingPresentation(themed).outline

            expect(outline.size).toBe(original.size)
            expect(outline.style).toEqual(original.style)
            expect(outline.snakeLengthFraction).toBe(original.snakeLengthFraction)
            expect(outline.durationMs).toBe(original.durationMs)
            expect(outline.spinCycle).toEqual(original.spinCycle)
            const { texture } = outline
            const reference = original.texture

            if (
                texture.kind !== 'pixels'
                || reference.kind !== 'pixels'
            )
                throw new Error('Expected a baked loading texture')

            expect(texture.size).toEqual(reference.size)
            expect(texture.rgba.length).toBe(reference.rgba.length)
            expect(themed.workspaceLoadingOutline.colors).toEqual(preset.components.loadingSpinner.colors)
            expect(themed.workspaceLoadingOutline.glassMaterial).toEqual(settings.mediaNode.inProgressOutlineAnimation.styles.glassMaterial)
            expect(texture.rgba.every((value, index) => index % 4 !== 3 || value === reference.rgba[index])).toBe(true)
            expect(texture.rgba.every((value, index) => value === reference.rgba[index])).toBe(preset === lixpiLightTheme)
        }
    })

    it('applies supplied canvas colors without requiring or retaining the application palette', () => {
        const palette = {
            steelBlue: '#102030',
            offWhite: '#fefefe',
            nightBlue: '#304050',
        }
        const settings = createLixpiCanvasSettings(palette)
        expect(settings.connector.styles.lineDefaultColor).toBe(palette.steelBlue)
        expect(settings.mediaBranchLineage.branchOrigin.styles).toMatchObject({
            backgroundColor: palette.steelBlue,
            borderColor: palette.steelBlue,
            iconColor: palette.offWhite,
        })
        palette.steelBlue = '#abcdef'
        expect(settings.connector.styles.lineDefaultColor).toBe('#102030')
    })
})
