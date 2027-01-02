import {
    LoadingStatus,
    type CanvasCollaborationEvent,
} from '@lixpi/constants'
import {
    WorkspaceCanvasSurface,
    createWorkspaceCanvas,
} from '@lixpi/canvas-components/workspace'
import {
    uploadCanvasAsset,
    importCanvasAssetUrl,
} from '$src/canvas-adapters/asset-ingest.ts'
import {
    type WebClientRouterService,
} from '@lixpi/web-client-service-factory'
import {
    type AuthClientInstance,
} from '@lixpi/auth-client'
import { createWorkspaceCanvasHost } from '$src/canvas-adapters/workspace-canvas-host.ts'
import {
    type AssetService,
} from '$src/services/asset-service.ts'
import {
    bindCanvasTheme,
    type CanvasThemeSource,
} from '@lixpi/canvas-components/theme'
import {
    getDocumentCaretRect,
    getDocumentSelectionRects,
    readDocumentCaret,
} from '@lixpi/prosemirror/frontend/document-view'
import { Lifetime } from '@lixpi/canvas-engine/frontend/runtime'
import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import { createContextPreviewTile } from '@lixpi/canvas-components/workspace/context'
import { initializeCanvasThemeStore } from '$src/canvas-adapters/canvas-theme.ts'
import { workspaceStore } from '$src/stores/workspaceStore.ts'
import { assetsStore } from '$src/stores/assetsStore.ts'
import { assetDocumentsStore } from '$src/stores/assetDocumentsStore.ts'
import { servicesStore } from '$src/stores/servicesStore.ts'
import { settings } from '$src/settings.ts'
import '@lixpi/canvas-components/styles/workspace'
import '@lixpi/canvas-components/styles/composition'
import '$src/canvas-adapters/workspace-theme.scss'
import '@lixpi/canvas-components/styles/workspace/library-panels'

export type WorkspaceCanvasViewInstance = {
    el: HTMLElement
    destroy: () => void
}

export type WorkspaceCanvasViewConfig = {
    assetService: AssetService
    auth: AuthClientInstance
    router: WebClientRouterService
    theme?: CanvasThemeSource
}

class WorkspaceAgentOutputPreview {
    private readonly lifetime = new Lifetime()
    private readonly environment: ReturnType<ReturnType<typeof createWorkspaceCanvasHost>['contextEnvironment']>
    private tile?: ReturnType<typeof createContextPreviewTile>
    private revision?: string

    constructor(
        contextEnvironment: ReturnType<typeof createWorkspaceCanvasHost>['contextEnvironment'],
        private readonly workspaceId: string,
        private readonly assetId: string,
        private readonly target: HTMLElement,
    ) {
        this.environment = contextEnvironment({
            document: target.ownerDocument,
            getAsset: id => assetsStore.get(id),
            getDocuments: () => [{
                documentId: assetId,
                content: assetDocumentsStore.get(assetId, 'content')?.doc,
            }],
            getThreads: () => [],
        })
        this.lifetime.own(
            workspaceStore.subscribe(this.refresh),
        )
        this.lifetime.own(
            assetsStore.subscribe(this.refresh),
        )
        this.lifetime.own(
            assetDocumentsStore.subscribe(this.refresh),
        )
        this.refresh()
    }

    private refresh = (): void => {
        const asset = assetsStore.get(this.assetId)
        const currentWorkspace = workspaceStore.getData('workspaceId') === this.workspaceId
        const visible = currentWorkspace && asset?.states.lifecycle === 'active'
        const placement = visible
            && asset
            ? workspaceStore.getData('canvasState')?.nodes.find(candidate => 'assetId' in candidate && candidate.assetId === this.assetId)
            : undefined
        const mediaKind = asset?.media?.kind
        const kind = mediaKind === 'document' ? 'mediaDocument' : (mediaKind ?? (asset?.documents.content ? 'document' : undefined))
        const content = asset?.artifact
            ? {
                type: 'capabilityArtifact' as const,
                artifactTypeId: asset.artifact.artifactTypeId,
            }
            : kind
                ? { type: kind } as const
                : undefined
        const node = placement ?? (visible
            && asset?.originWorkspaceId === this.workspaceId
            && content
            ? {
                ...content,
                nodeId: this.assetId,
                assetId: this.assetId,
                position: {
                    x: 0,
                    y: 0,
                },
                dimensions: {
                    width: 120,
                    height: 80,
                },
            }
            : undefined)
        const next = node ? JSON.stringify([node.nodeId, asset?.revision, assetDocumentsStore.get(this.assetId, 'content')?.version]) : undefined

        if (next === this.revision)
            return

        this.revision = next
        this.tile?.destroy()
        this.tile = node ? createContextPreviewTile({
            node,
            environment: this.environment,
        }) : undefined
        this.target.replaceChildren(...(this.tile ? [this.tile.dom] : []))
    }

    destroy = (): void => {
        this.lifetime.destroy()
        this.tile?.destroy()
        this.target.replaceChildren()
    }
}

class WorkspaceCanvasView implements WorkspaceCanvasViewInstance {
    readonly el: HTMLDivElement
    private readonly lifetime = new Lifetime()
    private readonly connectionObserver: MutationObserver
    private stopWaitingForWorkspace: (() => void) | null = null
    private mounted = false

    constructor(private readonly config: WorkspaceCanvasViewConfig) {
        const html = createDocumentHtml(document)
        this.el = html`<div className="workspace-canvas-host"></div>` as HTMLDivElement

        this.lifetime.own(() => this.el.remove())
        this.connectionObserver = new MutationObserver(this.mountWhenConnected)
        this.lifetime.own(() => this.connectionObserver.disconnect())
        this.connectionObserver.observe(
            document.documentElement,
            {
                childList: true,
                subtree: true,
            },
        )
        const stopWorkspace = workspaceStore.subscribe(this.mountWhenConnected)
        const stopRoute = config.router.subscribe(this.mountWhenConnected)
        this.stopWaitingForWorkspace = () => {
            stopWorkspace()
            stopRoute()
        }
        this.lifetime.own(() => this.stopWaitingForWorkspace?.())
        this.mountWhenConnected()
    }

    private mountWhenConnected = (): void => {
        if (
            this.mounted
            || this.lifetime.signal.aborted
            || !this.el.isConnected
        )
            return

        const workspaceId = this.config.router.getCurrentRoute().routeParams.workspaceId
        const status = workspaceStore.getMeta('loadingStatus')

        if (
            !workspaceId
            || workspaceStore.getData('workspaceId') !== workspaceId
            || (status !== LoadingStatus.success && status !== LoadingStatus.error)
        )
            return

        this.mounted = true
        this.connectionObserver.disconnect()
        this.stopWaitingForWorkspace?.()
        this.stopWaitingForWorkspace = null

        try {
            const theme = this.config.theme ?? initializeCanvasThemeStore(this.el)
            this.lifetime.own(
                bindCanvasTheme(this.el, theme),
            )
            const surface = this.createSurface(theme)
            this.lifetime.own(() => surface.destroy())
            this.el.append(surface.el)
        } catch (error) {
            this.lifetime.destroy()

            throw error
        }
    }

    private createSurface(theme: CanvasThemeSource) {
        const {
            assetService,
            auth,
            router,
        } = this.config

        const host = createWorkspaceCanvasHost({
            assetService,
            auth,
            theme,
            openWorkspace: workspaceId => {
                router.navigateTo(
                    '/workspace/:workspaceId',
                    {
                        params: { workspaceId },
                        shouldFetchData: true,
                    },
                )
                workspaceStore.beginWorkspaceLoad(workspaceId)
            },
        })

        return new WorkspaceCanvasSurface(
            {
                panel: settings.rightSidePanel,
                insertionWidth: settings.mediaNode.image.defaultInsertionWidth,
            },
            {
                document,
                agents: {
                    conversations: host.conversations,
                    mountOutputPreview: (
                        workspaceId,
                        assetId,
                        target,
                    ) => new WorkspaceAgentOutputPreview(
                        host.contextEnvironment,
                        workspaceId,
                        assetId,
                        target,
                    ).destroy,
                    appearance: host.settings,
                    theme: host.theme,
                },
                caret: {
                    read: readDocumentCaret,
                    rects: (
                        node,
                        anchor,
                        head,
                    ) => {
                        const editor = node.matches('.ProseMirror') ? node : node.querySelector('.ProseMirror')

                        return editor ? getDocumentSelectionRects(
                            editor,
                            anchor,
                            head,
                        ) : []
                    },
                    rect: (node, position) => {
                        const editor = node.matches('.ProseMirror') ? node : node.querySelector('.ProseMirror')

                        return editor ? getDocumentCaretRect(editor, position) : null
                    },
                },
                readSnapshot: () => ({
                    canvasId: host.conversations.activeArtifact?.(
                        workspaceStore.getData('workspaceId'),
                    ).canvasId ?? null,
                    workspaceId: String(router.getCurrentRoute().routeParams.workspaceId ?? ''),
                    loadedWorkspaceId: workspaceStore.getData('workspaceId'),
                    organizationId: String(workspaceStore.getData('organizationId') ?? ''),
                    loadingStatus: workspaceStore.getMeta('loadingStatus'),
                    canvasState: workspaceStore.getData('canvasState'),
                    assets: assetsStore.getAll(),
                }),
                readDocument: (assetId, role) => assetDocumentsStore.get(assetId, role)?.doc,
                subscriptions: [
                    changed => router.subscribe(changed),
                    changed => workspaceStore.subscribe(changed),
                    changed => assetsStore.subscribe(changed),
                    changed => assetDocumentsStore.subscribe(changed),
                ],
                session: workspaceId => {
                    const sessions = servicesStore.getData('workspaceService')?.canvasSessions

                    if (!sessions)
                        throw new Error('CANVAS_WRITE_COORDINATOR_UNAVAILABLE')

                    return sessions.get(workspaceId)
                },
                ...(servicesStore.getData('workspaceService')?.collaborate ? {
                    collaborate: (workspaceId: string, changed: (
                        event: CanvasCollaborationEvent,
                        actorId: string,
                    ) => void) => {
                        const service = servicesStore.getData('workspaceService')

                        if (!service)
                            throw new Error('CANVAS_COLLABORATION_UNAVAILABLE')

                        return service.collaborate(
                            auth,
                            workspaceId,
                            changed,
                        )
                    },
                    cameraStorage: {
                        get: (key: string) => sessionStorage.getItem(key),
                        set: (key: string, value: string) => sessionStorage.setItem(key, value),
                    },
                    cameraStorageKey: (workspaceId: string) => `lixpi:canvas-camera:${auth.userStore.getData('userId')}:${workspaceId}`,
                } : {}),
                membership: {
                    attach: request => assetService.attach({
                        ...request,
                        canvasId: host.conversations.activeArtifact?.(request.workspaceId).canvasId,
                    }),
                    detach: request => assetService.detach({
                        ...request,
                        canvasId: host.conversations.activeArtifact?.(request.workspaceId).canvasId,
                    }),
                    now: Date.now,
                },
                ingest: {
                    createDocument: request => assetService.create({
                        ...request,
                        primaryCategory: 'document',
                    }),
                    uploadFile: request => uploadCanvasAsset(auth, request),
                    importUrl: request => importCanvasAssetUrl(auth, request),
                    refreshAsset: async (assetId, workspaceId) => {
                        const result = await assetService.refresh(assetId, workspaceId)

                        return 'error' in result ? result : {}
                    },
                },
                createId: () => crypto.randomUUID(),
                now: Date.now,
                publishTransient: (workspaceId, state) => {
                    if (
                        router.getCurrentRoute().routeParams.workspaceId !== workspaceId
                        || workspaceStore.getData('workspaceId') !== workspaceId
                    )
                        return

                    workspaceStore.updateCanvasState(state)
                },
                synchronizeAssets: workspaceId => assetService.startWorkspaceSynchronization(workspaceId),
                storage: {
                    get: key => localStorage.getItem(key),
                    set: (key, value) => localStorage.setItem(key, value),
                    remove: key => localStorage.removeItem(key),
                },
                setTimer: (callback, delay) => {
                    const timer = setTimeout(callback, delay)

                    return () => clearTimeout(timer)
                },
                onPageHide: callback => {
                    window.addEventListener('pagehide', callback)

                    return () => window.removeEventListener('pagehide', callback)
                },
                createRenderer: options => createWorkspaceCanvas(options, host),
                reportError: (message, error) => console.error(message, error),
            },
        )
    }

    destroy = (): void => void this.lifetime.destroy()
}

export const createWorkspaceCanvasView = (config: WorkspaceCanvasViewConfig): WorkspaceCanvasViewInstance => new WorkspaceCanvasView(config)
