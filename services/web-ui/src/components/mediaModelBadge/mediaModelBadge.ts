import { settings } from '$src/settings.ts'
import { aiModelsStore } from '$src/stores/aiModelsStore.ts'
import {
    getMediaModelBadgeMeta as getMeta,
    resolveMediaModelBadgeConfig as resolveConfig,
    applyMediaModelBadgeStyleProperties as applyStyles,
    type MediaModelBadgeConfig,
    type MediaModelBadgeStyleOptions,
} from '@lixpi/canvas-components/workspace'
export type {
    MediaModelBadgeConfig,
    MediaModelBadgeMeta,
    MediaModelBadgeStyleOptions,
} from '@lixpi/canvas-components/workspace'
export const getMediaModelBadgeMeta = (config: MediaModelBadgeConfig) => getMeta(
    config,
    settings,
    aiModelsStore.getData(),
)
export const resolveMediaModelBadgeConfig = (config: MediaModelBadgeConfig) => resolveConfig(
    config,
    settings,
    aiModelsStore.getData(),
)
export const applyMediaModelBadgeStyleProperties = (
    host: HTMLElement,
    options: MediaModelBadgeStyleOptions = {},
) => applyStyles(
    host,
    settings,
    options,
)
