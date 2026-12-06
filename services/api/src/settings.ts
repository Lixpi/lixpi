import {
    mediaGenerationLayoutSettings,
    workspaceCollisionSettings,
    workspacePersistenceSettings,
    type MediaGenerationLayoutSettings,
    type WorkspaceCollisionSettings,
    type WorkspacePersistenceSettings,
} from '@lixpi/constants'

import {
    type NavigationPersistenceSettings,
} from './services/workspace-navigation/workspace-navigation-limits.ts'

export type ApiSettings = {
    navigationPersistence: NavigationPersistenceSettings
    // Canvas projection geometry used when persisting generated-media lineage.
    // Sourced from the shared mediaGenerationLayoutSettings in @lixpi/constants
    // so the API and the WebUI place nodes with identical dimensions and gaps.
    mediaGenerationCanvasProjection: MediaGenerationLayoutSettings
    // Shared collision settings used by API-owned generated-media geometry.
    workspaceCollision: WorkspaceCollisionSettings
    // Shared persistence cadence; individual transports choose when to use it.
    workspacePersistence: WorkspacePersistenceSettings
}

export const settings: ApiSettings = {
    navigationPersistence: {
        requestIntervalMs: workspacePersistenceSettings.debounceMs,
        requestBurst: 6,
        maxDocumentBytes: 512 * 1024,
        maxNodes: 4096,
        maxDepth: 64,
        maxWorkspaceChanges: 128,
    },
    mediaGenerationCanvasProjection: mediaGenerationLayoutSettings,
    workspaceCollision: workspaceCollisionSettings,
    workspacePersistence: workspacePersistenceSettings,
}
