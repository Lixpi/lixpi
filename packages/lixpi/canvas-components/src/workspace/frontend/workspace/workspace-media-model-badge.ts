import {
    type WorkspaceCanvasHost,
} from './workspace-canvas-host.ts'
import {
    getAiModelIcon,
    getAiProviderColorIcon,
    getAiProviderIcon,
} from '@lixpi/prosemirror/frontend/editor'
import {
    applyMediaModelBadgeStyleProperties as applySharedMediaModelBadgeStyleProperties,
    type MediaModelBadgeConfig as SharedMediaModelBadgeConfig,
} from '@lixpi/ui-kit/components/media-model-badge'

export type MediaModelCatalogEntry = {
    provider?: string
    model?: string
    title?: string
    providerTitle?: string
    colorIconName?: string
}

export type MediaModelBadgeConfig = {
    modelId?: string | null
    modelProvider?: string | null
    iconOnly?: boolean
    // Use the monochrome provider glyph instead of the brand-colored icon. Useful
    // where the badge sits inline next to muted text (e.g. lineage attribution).
    monochromeIcon?: boolean
}

export type MediaModelBadgeStyleOptions = {
    scale?: number
}

type MediaModelParts = {
    provider: string
    model: string
}

export type MediaModelBadgeMeta = {
    providerTitle: string
    modelTitle: string
    icon: string | null
    label: string
}

const normalize = (value: string | null | undefined): string => {
    return String(value ?? '')
        .trim()
        .toLowerCase()
}

const splitMediaModelId = (modelId: string): MediaModelParts => {
    const colonIndex = modelId.indexOf(':')

    if (colonIndex > 0) {
        return {
            provider: modelId.slice(0, colonIndex),
            model: modelId.slice(colonIndex + 1),
        }
    }

    const slashIndex = modelId.indexOf('/')

    if (slashIndex > 0) {
        return {
            provider: modelId.slice(0, slashIndex),
            model: modelId.slice(slashIndex + 1),
        }
    }

    return {
        provider: '',
        model: modelId,
    }
}

const normalizeScale = (scale: number | null | undefined): number => {
    return Number.isFinite(
        Number(scale),
    )
        && Number(scale) > 0
        ? Number(scale)
        : 1
}

const scaleCssLength = (
    value: string,
    scale: number,
): string => {
    const match = String(value)
        .trim()
        .match(/^(-?\d+(?:\.\d+)?)([a-z%]+)$/i)

    if (!match)
        return value

    return `${Number(match[1]) * scale}${match[2]}`
}

const findMediaModelMeta = (
    modelId: string,
    modelProvider: string,
    models: readonly MediaModelCatalogEntry[],
): MediaModelCatalogEntry | null => {
    const {
        provider,
        model,
    } = splitMediaModelId(modelId)
    const normalizedProvider = normalize(provider || modelProvider)
    const normalizedModel = normalize(model)
    const normalizedModelId = normalize(modelId)

    return (
        models.find(candidate => {
            const candidateProvider = normalize(candidate.provider)
            const candidateModel = normalize(candidate.model)
            const candidateModelId = normalize(`${candidate.provider ?? ''}:${candidate.model ?? ''}`)

            if (normalizedProvider)
                return candidateProvider === normalizedProvider && candidateModel === normalizedModel

            return candidateModel === normalizedModel || candidateModelId === normalizedModelId
        }) ?? null
    )
}

export const getMediaModelBadgeMeta = (
    config: MediaModelBadgeConfig,
    settings: WorkspaceCanvasHost['settings'],
    models: readonly MediaModelCatalogEntry[],
): MediaModelBadgeMeta => {
    const modelId = String(config.modelId ?? '')
    const modelProvider = String(config.modelProvider ?? '')
    const {
        provider,
        model,
    } = splitMediaModelId(modelId)
    const providerKey = provider || modelProvider
    const modelMeta = findMediaModelMeta(
        modelId,
        providerKey,
        models,
    )
    const providerTitle = modelMeta?.providerTitle ?? providerKey
    const modelTitle = modelMeta?.title ?? model
    const label = providerTitle
        && modelTitle
        ? `${providerTitle}${settings.mediaNode.generatedMediaControls.modelBadgeSeparator}${modelTitle}`
        : providerTitle || modelTitle
    const icon = config.monochromeIcon
        ? (getAiProviderIcon(providerTitle) ?? getAiProviderIcon(providerKey))
        : (getAiModelIcon(modelMeta?.colorIconName)
            ?? getAiProviderColorIcon(providerTitle)
            ?? getAiProviderColorIcon(providerKey)
            ?? getAiProviderIcon(providerTitle)
            ?? getAiProviderIcon(providerKey))

    return {
        providerTitle,
        modelTitle,
        icon,
        label,
    }
}

export const resolveMediaModelBadgeConfig = (
    config: MediaModelBadgeConfig,
    settings: WorkspaceCanvasHost['settings'],
    models: readonly MediaModelCatalogEntry[],
): SharedMediaModelBadgeConfig => {
    const {
        providerTitle,
        modelTitle,
        icon,
        label,
    } = getMediaModelBadgeMeta(
        config,
        settings,
        models,
    )

    return {
        providerTitle,
        modelTitle,
        icon,
        label,
        separator: settings.mediaNode.generatedMediaControls.modelBadgeSeparator,
        iconOnly: config.iconOnly,
    }
}

export const applyMediaModelBadgeStyleProperties = (
    host: HTMLElement,
    settings: WorkspaceCanvasHost['settings'],
    options: MediaModelBadgeStyleOptions = {},
): void => {
    const generatedMediaControlsStyles = settings.mediaNode.generatedMediaControls.styles
    const scale = normalizeScale(options.scale)
    applySharedMediaModelBadgeStyleProperties(
        host,
        {
            iconSize: `${settings.mediaNode.generatedMediaControls.iconSize * scale}px`,
            topGap: `${settings.mediaNode.generatedMediaControls.gap * scale}px`,
            iconGap: scaleCssLength(generatedMediaControlsStyles.modelBadgeIconGap, scale),
            providerColor: generatedMediaControlsStyles.modelBadgeProviderColor,
            modelColor: generatedMediaControlsStyles.modelBadgeModelColor,
            nameFontSize: scaleCssLength(generatedMediaControlsStyles.modelBadgeNameFontSize, scale),
            nameFontWeight: String(generatedMediaControlsStyles.modelBadgeNameFontWeight),
            nameLineHeight: String(generatedMediaControlsStyles.modelBadgeNameLineHeight),
        },
    )
    host.style.setProperty('--canvas-node-footer-color', generatedMediaControlsStyles.infoButtonColor)
    host.style.setProperty('--canvas-node-footer-hover-color', generatedMediaControlsStyles.infoButtonHoverColor)
}
