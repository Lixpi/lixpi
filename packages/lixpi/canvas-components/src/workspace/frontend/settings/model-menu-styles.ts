import {
    settings,
    type AiPromptInputModelMenuSettings,
} from './ui-settings.ts'

type AiPromptInputModelMenuStyleSettings = AiPromptInputModelMenuSettings['styles']

const modelMenuCssVariables: Array<[string, keyof AiPromptInputModelMenuStyleSettings]> = [
    ['--ai-prompt-model-menu-trigger-color', 'triggerColor'],
    ['--ai-prompt-model-menu-trigger-active-color', 'triggerActiveColor'],
    ['--ai-prompt-model-menu-trigger-active-background', 'triggerActiveBackground'],
    ['--ai-prompt-model-menu-trigger-focus-outline', 'triggerFocusOutline'],
    ['--ai-prompt-model-menu-info-bubble-width', 'infoBubbleWidth'],
    ['--ai-prompt-model-menu-info-bubble-border-radius', 'infoBubbleBorderRadius'],
    ['--ai-prompt-model-menu-info-bubble-background', 'infoBubbleBackground'],
    ['--ai-prompt-model-menu-info-bubble-box-shadow', 'infoBubbleBoxShadow'],
    ['--ai-prompt-model-menu-info-bubble-color', 'infoBubbleColor'],
    ['--ai-prompt-model-menu-section-divider-height', 'sectionDividerHeight'],
    ['--ai-prompt-model-menu-section-divider-gradient', 'sectionDividerGradient'],
    ['--ai-prompt-model-menu-section-divider-border-radius', 'sectionDividerBorderRadius'],
    ['--ai-prompt-model-menu-section-title-color', 'sectionTitleColor'],
    ['--ai-prompt-model-menu-control-label-color', 'controlLabelColor'],
    ['--ai-prompt-model-menu-control-label-font-size', 'controlLabelFontSize'],
    ['--help-tooltip-trigger-border', 'helpTooltipTriggerBorder'],
    ['--help-tooltip-trigger-background', 'helpTooltipTriggerBackground'],
    ['--help-tooltip-trigger-color', 'helpTooltipTriggerColor'],
    ['--help-tooltip-trigger-hover-background', 'helpTooltipTriggerHoverBackground'],
    ['--help-tooltip-trigger-hover-color', 'helpTooltipTriggerHoverColor'],
    ['--help-tooltip-trigger-focus-outline', 'helpTooltipTriggerFocusOutline'],
    ['--help-tooltip-background', 'helpTooltipBackground'],
    ['--help-tooltip-border', 'helpTooltipBorder'],
    ['--help-tooltip-border-radius', 'helpTooltipBorderRadius'],
    ['--help-tooltip-box-shadow', 'helpTooltipBoxShadow'],
    ['--help-tooltip-color', 'helpTooltipColor'],
]

const canvasModelMenuVariables: Partial<Record<keyof AiPromptInputModelMenuStyleSettings, string>> = {
    triggerColor: '--canvas-text-muted',
    triggerActiveColor: '--canvas-text',
    triggerActiveBackground: '--canvas-surface-hover',
    triggerFocusOutline: '--canvas-control-focus-outline',
    infoBubbleBorderRadius: '--canvas-panel-radius',
    infoBubbleBackground: '--canvas-surface-raised',
    infoBubbleBoxShadow: '--canvas-shadow',
    infoBubbleColor: '--canvas-text',
    sectionDividerGradient: '--canvas-node-footer-separator-gradient',
    sectionDividerBorderRadius: '--canvas-control-radius',
    sectionTitleColor: '--canvas-text',
    controlLabelColor: '--canvas-text-muted',
    controlLabelFontSize: '--canvas-font-size',
    helpTooltipTriggerBorder: '--canvas-panel-border',
    helpTooltipTriggerBackground: '--canvas-surface',
    helpTooltipTriggerColor: '--canvas-text-muted',
    helpTooltipTriggerHoverBackground: '--canvas-surface-hover',
    helpTooltipTriggerHoverColor: '--canvas-text',
    helpTooltipTriggerFocusOutline: '--canvas-control-focus-outline',
    helpTooltipBackground: '--canvas-surface-raised',
    helpTooltipBorder: '--canvas-panel-border',
    helpTooltipBorderRadius: '--canvas-panel-radius',
    helpTooltipBoxShadow: '--canvas-shadow',
    helpTooltipColor: '--canvas-text',
}

const productModelMenuVariables: Partial<Record<keyof AiPromptInputModelMenuStyleSettings, string>> = {
    triggerColor: '--canvas-lixpi-menu-trigger',
    triggerActiveColor: '--canvas-lixpi-menu-trigger-active',
    triggerActiveBackground: '--canvas-lixpi-menu-hover',
    infoBubbleBackground: '--canvas-lixpi-menu-background',
    infoBubbleBoxShadow: '--canvas-lixpi-menu-shadow',
    infoBubbleColor: '--canvas-lixpi-menu-text',
    sectionDividerGradient: '--canvas-lixpi-menu-divider',
    sectionTitleColor: '--canvas-lixpi-menu-title',
    controlLabelColor: '--canvas-lixpi-menu-label',
    controlLabelFontSize: '--canvas-lixpi-menu-label-size',
}

export const applyAiModelMenuStyleSettings = (
    element: HTMLElement,
    modelMenuStyleSettings = settings.aiPromptInput.modelMenu.styles,
): void => {
    for (const [propertyName, settingKey] of modelMenuCssVariables) {
        const token = canvasModelMenuVariables[settingKey]
        const fallback = modelMenuStyleSettings[settingKey]
        const themedFallback = token ? `var(${token}, ${fallback})` : fallback
        const productToken = productModelMenuVariables[settingKey]
        element.style.setProperty(propertyName, productToken ? `var(${productToken}, ${themedFallback})` : themedFallback)
    }
}
