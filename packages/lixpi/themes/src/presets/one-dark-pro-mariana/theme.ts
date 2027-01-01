import { defineTheme } from '../../define-theme.ts'
import { lixpiPalette } from '../../palettes/lixpi.ts'
import {
    marianaPalette,
    marianaSelectionPalette,
    marianaSpinnerColors,
} from '../../palettes/mariana.ts'
import { createSharedComponentValues } from '../../shared/components.ts'
import { createMarianaRoles } from './roles.ts'

// Native controls and the stylesheet use the same role assignments. Only the
// palette changes from concrete swatches to upstream CSS references.
export const createMarianaTheme = (palette: Parameters<typeof createMarianaRoles>[0]) => {
    const roles = createMarianaRoles(palette)
    const {
        surface,
        text,
        border,
        accent,
        navigation,
        shadow,
        control,
        editor,
    } = roles
    const components = createSharedComponentValues()
    const {
        dropdown,
        composer,
        chat,
    } = components

    components.canvasSelection = {
        border: marianaSelectionPalette.skyBlue65,
        fill: marianaSelectionPalette.skyBlue12,
        overlayBorder: marianaSelectionPalette.skyBlue50,
        overlayFill: marianaSelectionPalette.skyBlue08,
    }
    components.introPage.iconColor = lixpiPalette.fernSage
    components.loadingSpinner.colors = [...marianaSpinnerColors]

    const { authPanel } = components
    authPanel.authPanel.base.background = surface.page
    authPanel.authPanel.base.foreground = text.body
    authPanel.authPanel.base.fontFamily = roles.typography.body.fontFamily
    authPanel.eyebrow.base.foreground = navigation.sidebar.sectionLabel
    authPanel.title.base.foreground = text.heading
    authPanel.description.base.foreground = text.secondary
    authPanel.footer.base.foreground = text.muted
    authPanel.notice.base.background = surface.card
    authPanel.notice.base.border = `1px solid ${border.default}`
    authPanel.notice.base.foreground = text.body
    authPanel.brand.base.background = surface.inset
    authPanel.brand.base.foreground = text.heading
    authPanel.brandGradient = [surface.inset, surface.card, surface.page, surface.hover]
    authPanel.brandUnderlay.base.background = 'none'
    authPanel.brandOverlay.base.shadow = 'none'
    authPanel.wordmark.base.foreground = text.heading
    authPanel.brandCaption.base.foreground = text.secondary

    components.navigation.row.feedback = {
        marginInline: '0',
        radius: navigation.item.radius,
        hoverBackground: navigation.item.hover,
        hoverForeground: text.body,
        activeBackground: navigation.item.active,
        activeForeground: text.heading,
    }

    const { menu } = dropdown
    dropdown.popover.popoverBoxShadow = shadow.card
    menu.item.hoverBackground = surface.hover
    menu.item.selectedBackground = surface.active
    menu.item.headerBackground = surface.inset
    menu.item.hoverForeground = text.body
    menu.item.selectedForeground = text.heading

    for (const variant of [menu.defaults, menu.light, menu.dark]) {
        variant.surfaceBackground = navigation.sidebar.background
        variant.surfaceForeground = text.secondary
        variant.itemIcon = text.secondary
        variant.stateLayer = surface.hover
        variant.accent = accent.primary
    }

    for (const variant of [menu.light, menu.dark]) {
        variant.glyphBase = text.secondary
        variant.triggerBackground = surface.hover
        variant.filterForeground = text.secondary
    }

    for (const variant of Object.values(components.slidingDropdown)) {
        variant.surface.openBackgroundColor = control.dropdown.background
        variant.indicator.backgroundColor = control.dropdown.indicator
        variant.indicator.insetShadow.topColor = border.subtle
        variant.indicator.closedBorderColor = border.subtle
        variant.indicator.openBorderColor = border.default
        variant.option.textColor = control.dropdown.inactive
        variant.option.activeTextColor = control.dropdown.selected
        variant.option.disabledTextColor = control.dropdown.disabled
    }

    const {
        input,
        controls,
        references,
        workspace,
    } = composer
    input.inputFloating.base.rimColor = border.default
    input.inputFloating.base.shadow = shadow.card
    input.inputWrapper.base.background = surface.inset
    input.inputWrapper.base.shadow = 'none'
    input.inputWrapper.base.backdropFilter = 'none'
    input.inputContent.base.foreground = text.body
    input.inputContentUnderlay.base.foreground = editor.placeholder.foreground
    input.emptyNodePlaceholderUnderlay.base.foreground = editor.placeholder.foreground
    input.sendIcon.base.fill = text.heading
    input.dotsDropdownMenuButton.base.foreground = text.secondary
    input.mediaConfigToggle.base.foreground = text.secondary
    input.mediaConfigDescription.base.foreground = text.muted
    input.modelConfigAdd.base.foreground = text.secondary
    input.modelConfigRemove.hover.background = surface.hover
    controls.sendIcon.base = {
        fill: text.secondary,
        foreground: text.secondary,
    }
    controls.sendIcon.hover = {
        fill: text.heading,
        foreground: text.heading,
    }
    controls.mediaModeSwitch.base.background = control.slidingSwitch.track
    controls.mediaModeSwitch.base.shadow = shadow.control
    controls.modelMenuTrigger.base.background = surface.inset
    controls.modelMenuTriggerSummary.base.foreground = text.secondary
    controls.modelMenuControlLabel.base.foreground = text.muted
    controls.bubbleMenuContent.base.shadow = shadow.card
    workspace.workspaceCanvasGlobalComposer.base.rimEffect = 'none'
    workspace.workspaceCanvasGlobalComposer.base.rimWidth = '1px'
    workspace.workspaceCanvasGlobalComposer.base.shadow = 'none'
    workspace.workspaceConversationPanel.base.shadow = shadow.card
    workspace.workspaceConversationPanel.base.backgroundOpacity = '0%'
    workspace.workspaceConversationPanel.base.resizeHandleColor = palette.slateGray
    workspace.workspaceConversationPanel.base.resizeHandleWidth = '1px'
    composer.modeSwitch = {
        trackBackgroundColor: control.slidingSwitch.track,
        indicatorBackgroundColor: control.slidingSwitch.indicator,
        unselectedOptionColor: control.slidingSwitch.inactive,
        hoveredOptionColor: control.slidingSwitch.hovered,
        selectedOptionColor: control.slidingSwitch.selected,
        indicatorBoxShadow: control.slidingSwitch.shadow,
    }
    composer.modelMenu = {
        ...composer.modelMenu,
        triggerColor: text.muted,
        triggerActiveColor: text.body,
        triggerActiveBackground: surface.hover,
        infoBubbleBackground: surface.inset,
        infoBubbleBoxShadow: shadow.card,
        infoBubbleColor: text.body,
        sectionDividerGradient: navigation.sidebar.separator,
        sectionTitleColor: text.heading,
        controlLabelColor: text.muted,
        selectedModelTagTextColor: text.body,
        selectedModelTagIconColor: text.secondary,
        helpTooltipTriggerColor: text.muted,
        helpTooltipTriggerHoverColor: text.body,
        helpTooltipBackground: surface.inset,
        helpTooltipBoxShadow: shadow.card,
        helpTooltipColor: text.body,
    }

    components.shiftingGradient.shiftingColors = [palette.slateBlue, palette.gunmetal, palette.stormGray, palette.steelGray]

    const {
        elements,
        styles,
    } = components.contextPreview
    elements.artifact.base.foreground = text.secondary
    elements.inlinePopover.base.background = surface.inset
    elements.inlinePopover.base.foreground = text.body
    elements.inlinePopover.base.shadow = shadow.card
    elements.capabilityDescriptionPopover.base.border = border.default
    elements.descriptionTermDivider.base.borderTop = border.subtle
    elements.descriptionMeta.base.foreground = text.muted
    elements.capabilityDescriptionStatus.base.foreground = text.secondary
    styles.controlsColor = text.secondary
    styles.tooltipBackground = surface.inset
    styles.tooltipBoxShadow = shadow.card
    styles.tooltipColor = text.body
    styles.videoBackground = surface.inset
    styles.videoGlyphBackground = control.button.neutral.background
    styles.videoGlyphColor = control.button.neutral.foreground
    styles.documentColor = text.body
    styles.documentSkeletonLineBackground = border.default
    styles.documentIconColor = text.secondary
    styles.documentTextColor = text.secondary
    styles.popoverTitleColor = text.heading
    styles.popoverTextColor = text.secondary
    styles.removeButtonBackground = control.button.neutral.background
    styles.removeButtonColor = control.button.neutral.foreground
    styles.removeButtonBoxShadow = shadow.control

    const chip = editor.referenceChip.onDark
    references.picker.base.border = `1px solid ${border.default}`
    references.picker.base.background = surface.inset
    references.picker.base.shadow = shadow.card
    references.picker.base.foreground = text.body
    references.pickerHeader.base.background = surface.inset
    references.pickerItem.base.background = surface.page
    references.pickerItem.hover.background = surface.hover
    references.pickerGlyph.base.background = surface.card
    references.pickerGlyph.base.foreground = chip.asset
    references.pickerGlyphCapabilityModule.base = {
        background: surface.card,
        foreground: chip.capability,
    }
    references.pickerGlyphCapabilityArtifact.base = {
        background: surface.card,
        foreground: chip.capability,
    }
    references.pickerGlyphSkill.base = {
        background: surface.card,
        foreground: chip.skill,
    }
    references.pickerCopyHint.base.foreground = text.muted
    references.pickerBadge.base.foreground = chip.asset
    references.pickerBadgeCapabilityModule.base.foreground = chip.capability
    references.pickerBadgeSkill.base.foreground = chip.skill
    references.pickerStatus.base.foreground = text.muted

    const { thread } = chat
    chat.animation.loadingSpinner.base.border = `2px solid ${border.default}`
    chat.animation.loadingSpinner.base.borderTopColor = text.body
    thread.generationPrompt.base.background = surface.inset
    thread.generationPrompt.base.borderLeft = `2px solid ${accent.secondary}`
    thread.generatedVideoPlaceholder.base.background = surface.inset
    thread.ink = text.body
    thread.responseForeground = text.body
    thread.strongForeground = text.strong
    thread.userMessageBubbleColor = control.button.neutral.background
    thread.userMessageBubbleSolidColor = control.button.neutral.background
    thread.userMessageTextColor = control.button.neutral.foreground
    thread.sendIcon.base.fill = text.body
    thread.generatedMediaRunPill.base.background = surface.card
    thread.lineageEvent.base.foreground = text.secondary
    thread.lineageEventIcon.base.background = control.button.neutral.background
    thread.lineageEventIcon.base.foreground = control.button.neutral.foreground
    thread.lineageEventIcon.base.border = border.default
    thread.spinnerRing.base.border = border.default
    thread.spinnerRing.base.borderTopColor = text.body
    thread.spinnerText.base.foreground = text.secondary
    thread.addToCanvasBtn.base = {
        background: control.button.primary.background,
        foreground: control.button.primary.foreground,
    }
    thread.addToCanvasBtn.hover.background = control.button.primary.hover
    thread.generatedImagePrompt.base.foreground = text.body
    thread.generatedImagePrompt.base.background = surface.inset
    thread.generatedImagePrompt.base.borderTop = border.default
    chat.panel.panelSectionDividerBorder = `1px solid ${border.default}`

    return defineTheme({
        name: 'one-dark-pro-mariana',
        colorScheme: 'dark',
        roles,
        components,
    })
}

export const oneDarkProMarianaTheme = createMarianaTheme(marianaPalette)
