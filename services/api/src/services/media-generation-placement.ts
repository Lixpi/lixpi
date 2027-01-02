import { runWithWorkspaceCanvas } from './workspace-canvas-scope.ts'

export const withMediaGenerationCanvas = async <T>(
    request: {
        workspaceId: string
        placementCanvasId?: string
    },
    project: () => Promise<T>,
): Promise<T | undefined> => request.placementCanvasId
    ? await runWithWorkspaceCanvas(
        request.workspaceId,
        request.placementCanvasId,
        project,
    )
    : undefined
