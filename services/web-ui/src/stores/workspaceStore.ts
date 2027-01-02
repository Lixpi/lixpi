import {
    createDefaultCanvasState,
    workspaceCanvasLoadPatch,
    workspaceCanvasStatePatch,
} from '@lixpi/canvas-components/workspace/shared'
import {
    LoadingStatus,
    type CanvasState,
    type Workspace,
    type WorkspaceArtifact,
} from '@lixpi/constants'
import { createStore } from '@lixpi/web-client-service-factory'

type Meta = {
    loadingStatus: LoadingStatus
    isInEdit: boolean
    requiresSave: boolean
}

type WorkspaceData = Omit<Workspace, 'accessList'> & {
    activeArtifact?: WorkspaceArtifact | null
    error?: unknown
}

type WorkspaceStoreState = {
    meta: Meta
    data: WorkspaceData
}

const initialState: WorkspaceStoreState = {
    meta: {
        loadingStatus: LoadingStatus.idle,
        isInEdit: false,
        requiresSave: false,
    },
    data: {
        workspaceId: '',
        name: '',
        accessType: 'private',
        canvasState: createDefaultCanvasState(),
        createdAt: 0,
        canvasStateUpdatedAt: 0,
        updatedAt: 0,
    },
}

export const workspaceStore = createStore({
    initialState,
    createMethods: store => ({
        beginWorkspaceLoad: (workspaceId: string): void =>
            void store.update(state => {
                const canvas = workspaceCanvasLoadPatch()

                return {
                    ...state,
                    meta: {
                        ...state.meta,
                        loadingStatus: LoadingStatus.loading,
                        ...canvas.meta,
                    },
                    data: {
                        ...state.data,
                        workspaceId,
                        activeArtifact: null,
                        name: '',
                        error: null,
                        ...canvas.data,
                        createdAt: 0,
                        updatedAt: 0,
                    },
                }
            }),
        // Publishes a loaded workspace and its success status in one change,
        // so subscribers such as the canvas render it once instead of first
        // seeing the data while the status still says loading.
        completeWorkspaceLoad: (workspace: Partial<WorkspaceData>): void =>
            void store.update(
                state => ({
                    ...state,
                    meta: {
                        ...state.meta,
                        loadingStatus: LoadingStatus.success,
                    },
                    data: {
                        ...state.data,
                        ...workspace,
                    },
                }),
            ),
        // Publishes a failed load in one change.
        failWorkspaceLoad: (error: unknown): void =>
            void store.update(
                state => ({
                    ...state,
                    meta: {
                        ...state.meta,
                        loadingStatus: LoadingStatus.error,
                    },
                    data: {
                        ...state.data,
                        error,
                    },
                }),
            ),
        updateCanvasState: (canvasState: CanvasState): void =>
            void store.update(state => {
                const canvas = workspaceCanvasStatePatch(canvasState, 'local-intent')

                return {
                    ...state,
                    meta: {
                        ...state.meta,
                        ...canvas.meta,
                    },
                    data: {
                        ...state.data,
                        ...canvas.data,
                    },
                }
            }),
    }),
})
