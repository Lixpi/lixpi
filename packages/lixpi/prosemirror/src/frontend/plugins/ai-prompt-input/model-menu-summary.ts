import { html } from '@lixpi/ui-primitives/dom'
import {
    type EditorAppearanceSettings,
} from '../../editor/editor-host-ports.ts'

type SummarySettings = Pick<EditorAppearanceSettings, 'aiModelControls'>

export type ModelMenuTriggerSummaryItem = {
    label: string
    icon?: string
    trailingIcons?: string[]
    iconVariant?: 'clock'
    aspectRatio?: string
}

const createModelMenuTriggerSummaryAspectRatioIcon = (
    value: string,
    settings: SummarySettings,
): HTMLElement | null => {
    const [widthValue, heightValue] = value.split(':').map(Number)

    if (
        !widthValue
        || !heightValue
    )
        return null

    const glyphStyles = settings.aiModelControls.styles.dimensionsGlyph
    const summaryScale = 0.85
    const ratio = widthValue / heightValue
    const width = Math.sqrt(glyphStyles.targetArea * ratio)
    const height = width / ratio
    const scale = Math.min(1, glyphStyles.maxDimension / Math.max(width, height))
    const aspectRatioIconStyle = {
        width: `${width * scale * summaryScale}px`,
        height: `${height * scale * summaryScale}px`,
        borderRadius: `${glyphStyles.cornerRadius * summaryScale}px`,
        borderWidth: `${glyphStyles.strokeWidth * summaryScale}px`,
    }

    return html`
        <span
            className="ai-prompt-model-menu-trigger-summary-aspect-ratio-icon"
            style=${aspectRatioIconStyle}
            aria-hidden="true"
        ></span>
    ` as HTMLSpanElement
}

const createModelMenuTriggerSummaryItem = (
    item: ModelMenuTriggerSummaryItem,
    settings: SummarySettings,
): HTMLElement => {
    const trailingIconNodes = item.trailingIcons?.map(
        icon =>
            html`
                <span
                    className="ai-prompt-model-menu-trigger-summary-icon"
                    innerHTML=${icon}
                    aria-hidden="true"
                ></span>
            ` as HTMLSpanElement,
    ) ?? []

    return html`
        <span className="ai-prompt-model-menu-trigger-summary-item">
            ${
                item.icon
                    ? html`
                        <span
                            className=${`ai-prompt-model-menu-trigger-summary-icon${item.iconVariant === 'clock' ? ' ai-prompt-model-menu-trigger-summary-clock-icon' : ''}`}
                            innerHTML=${item.icon}
                            aria-hidden="true"
                        ></span>
                    `
                    : null
            }
            ${item.aspectRatio ? createModelMenuTriggerSummaryAspectRatioIcon(item.aspectRatio, settings) : null}
            <span className="ai-prompt-model-menu-trigger-summary-label">${item.label}</span>
            ${trailingIconNodes}
        </span>
    ` as HTMLSpanElement
}

export const renderModelMenuTriggerSummary = (
    summaryEl: Element,
    summaryItems: ModelMenuTriggerSummaryItem[],
    settings: SummarySettings,
): void => {
    const summaryNodes: HTMLElement[] = []

    for (const [index, item] of summaryItems.entries()) {
        if (index === 1) {
            summaryNodes.push(
                html`
                    <span
                        className="canvas-node-footer-separator ai-prompt-model-menu-trigger-summary-separator"
                        aria-hidden="true"
                    ></span>
                ` as HTMLSpanElement,
            )
        } else if (index > 1) {
            summaryNodes.push(
                html`
                    <span
                        className="ai-prompt-model-menu-trigger-summary-dot-separator"
                        aria-hidden="true"
                    >·</span>
                ` as HTMLSpanElement,
            )
        }

        summaryNodes.push(
            createModelMenuTriggerSummaryItem(item, settings),
        )
    }

    summaryEl.replaceChildren(...summaryNodes)
}
