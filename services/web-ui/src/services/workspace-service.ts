import {
    WorkspaceCanvasSessionHub,
    normalizeWorkspaceCanvasState,
    preserveWorkspaceCanvasPresentation,
} from '@lixpi/canvas-components/workspace/shared'
import {
    type WebClientRouterService,
} from '@lixpi/web-client-service-factory'
import {
    type AuthClientInstance,
    type AuthTokenProvider,
} from '@lixpi/auth-client'
import { createWorkspacePersistencePorts } from '$src/canvas-adapters/workspace-persistence.ts'
import { WorkspaceCanvasCollaborationClient } from '$src/canvas-adapters/workspace-canvas-collaboration-client.ts'

import {
    NATS_SUBJECTS,
    type CanvasCollaborationEvent,
    type CanvasState,
    type CompositionCanvasNode,
    type Workspace,
    type WorkspaceArtifact,
    type WorkspaceArtifactRequest,
    type WorkspaceArtifactResult,
} from '@lixpi/constants'

const { WORKSPACE_SUBJECTS } = NATS_SUBJECTS

import { WORKSPACE_ROUTE_LOAD_REQUEST_TIMEOUT_MS } from '$src/services/requestTimeouts.ts'
import {
    measureWorkspaceOpen,
    measureWorkspaceOpenAsync,
} from '$src/services/workspace-open-timing.ts'

import { servicesStore } from '$src/stores/servicesStore.ts'
import { workspaceTreeStore } from '$src/stores/workspaceTreeStore.ts'
import { workspaceStore } from '$src/stores/workspaceStore.ts'

type WorkspaceRouter = Pick<WebClientRouterService, 'getRouteParams' | 'navigateTo'>

export type WorkspaceServiceConfig = {
    auth: AuthTokenProvider
    router: WorkspaceRouter
}

type CompositionReplacement = {
    pin: CompositionCanvasNode['composition']['pin']
    configuration: Record<string, unknown>
    deploymentId?: string | null
}

class WorkspaceService {
    private selection = 0

    private readonly activeCanvasId = (workspaceId: string): string | undefined => {
        const active = workspaceStore.getData('activeArtifact')

        return workspaceStore.getData('workspaceId') === workspaceId
            && active?.kind === 'canvas'
            ? active.id
            : undefined
    }

    readonly canvasSessions: WorkspaceCanvasSessionHub
    private readonly collaboration = new Map<string, WorkspaceCanvasCollaborationClient>()

    constructor(private readonly config: WorkspaceServiceConfig) {
        this.canvasSessions = new WorkspaceCanvasSessionHub(
            (_, canvasId) => createWorkspacePersistencePorts({
                ...config,
                canvasId,
                isCollaborating: workspaceId => this.collaboration.has(workspaceId) && this.collaboration.get(workspaceId)?.canvasId === canvasId,
                getCollaborationSessionId: workspaceId => {
                    const client = this.collaboration.get(workspaceId)

                    return client?.actorId
                        && client.canvasId === canvasId
                        ? client.sessionId
                        : undefined
                },
            }),
            this.activeCanvasId,
        )
    }

    collaborate(
        auth: AuthClientInstance,
        workspaceId: string,
        changed: (
            event: CanvasCollaborationEvent,
            actorId: string,
        ) => void,
    ) {
        const canvasId = this.activeCanvasId(workspaceId)
        const session = this.canvasSessions.get(workspaceId)
        const client = new WorkspaceCanvasCollaborationClient(
            auth,
            workspaceId,
            changed,
            async () => {
                try {
                    await session.persistence.retryInterruptedWrite()
                } catch {
                    // The persistence coordinator already reported the retry failure.
                }
            },
            canvasId,
        )
        this.collaboration.set(workspaceId, client)

        return {
            start: () => client.start(),
            update: client.update.bind(client),
            flush: () => client.flush(),
            follow: client.follow.bind(client),
            activity: client.activity.bind(client),
            acquireNode: client.acquireNode.bind(client),
            releaseNodes: client.releaseNodes.bind(client),
            destroy: () => {
                if (this.collaboration.get(workspaceId) === client)
                    this.collaboration.delete(workspaceId)

                client.destroy()
            },
        }
    }

    async artifacts(request: WorkspaceArtifactRequest): Promise<WorkspaceArtifactResult> {
        const {
            workspaceId,
            ...artifact
        } = request
        const response = (await servicesStore.getData('nats')!.request(
            artifact.action === 'list' ? WORKSPACE_SUBJECTS.GET_WORKSPACE : WORKSPACE_SUBJECTS.UPDATE_WORKSPACE,
            {
                workspaceId,
                artifact,
                token: await this.config.auth.getTokenSilently(),
            },
            WORKSPACE_ROUTE_LOAD_REQUEST_TIMEOUT_MS,
        )) as WorkspaceArtifactResult & { error?: string }

        if (
            response.error
            || !Array.isArray(response.artifacts)
        )
            throw new Error(response.error ?? 'WORKSPACE_ARTIFACTS_UNAVAILABLE')

        return response
    }

    async openArtifact(
        workspaceId: string,
        artifact: WorkspaceArtifact | null,
    ): Promise<void> {
        const selection = ++this.selection
        const current = () => this.selection === selection
            && workspaceStore.getData('workspaceId') === workspaceId
            && this.config.router.getRouteParams().workspaceId === workspaceId

        if (!current())
            return

        const session = this.canvasSessions.get(workspaceId)
        const canvasId = artifact?.kind === 'canvas' ? artifact.id : undefined
        const result = (await servicesStore.getData('nats')!.request(
            WORKSPACE_SUBJECTS.GET_WORKSPACE,
            {
                token: await this.config.auth.getTokenSilently(),
                workspaceId,
                ...(canvasId ? { canvasId } : {}),
            },
            WORKSPACE_ROUTE_LOAD_REQUEST_TIMEOUT_MS,
        )) as Workspace & { error?: string }

        if (!current())
            return

        if (
            result.error
            || result.workspaceId !== workspaceId
        )
            throw new Error(result.error ?? 'WORKSPACE_CHANGED')

        const canvasState = normalizeWorkspaceCanvasState(result.canvasState)
        const assets = servicesStore.getData('assetService')

        if (canvasId)
            await assets?.loadWorkspaceAssets(
                workspaceId,
                current,
                canvasState,
            )
        else if (artifact) {
            const document = await assets?.refresh(artifact.id, workspaceId)

            if (
                !document
                || 'error' in document
                || !document.documents.content
            )
                throw new Error('DOCUMENT_UNAVAILABLE')
        }

        if (!current())
            return

        await session.flush()
        await session.drain()

        if (!current())
            return

        const presentation = preserveWorkspaceCanvasPresentation(
            canvasState,
            workspaceStore.getData('canvasState'),
        )
        workspaceStore.setDataValues({
            activeArtifact: artifact,
            canvasState: {
                ...presentation,
                viewport: canvasState.viewport,
            },
            canvasStateUpdatedAt: result.canvasStateUpdatedAt,
            updatedAt: result.updatedAt,
        })
    }

    // `beforePublish` receives the fetched workspace before the store does.
    // Publishing renders the canvas synchronously, so work started there,
    // such as asset requests, goes out first and loads during the render.
    public async getWorkspace({
        workspaceId,
        signal,
        beforePublish,
    }: {
        workspaceId: string
        signal?: AbortSignal
        beforePublish?: (workspace: { canvasState: CanvasState }) => void
    }): Promise<void> {
        const superseded = (): boolean => Boolean(signal?.aborted) || this.config.router.getRouteParams().workspaceId !== workspaceId

        if (superseded())
            return

        this.selection += 1
        workspaceStore.beginWorkspaceLoad(workspaceId)

        try {
            const token = await this.config.auth.getTokenSilently()

            if (superseded())
                return

            const workspace: any = await measureWorkspaceOpenAsync(
                'fetch',
                workspaceId,
                async () => await servicesStore.getData('nats')!.request(
                    WORKSPACE_SUBJECTS.GET_WORKSPACE,
                    {
                        token,
                        workspaceId,
                    },
                    WORKSPACE_ROUTE_LOAD_REQUEST_TIMEOUT_MS,
                    signal,
                ),
            )

            if (superseded())
                return

            if (workspace.error) {
                workspaceStore.failWorkspaceLoad(workspace.error)

                return
            }

            const normalizedWorkspace = {
                ...workspace,
                canvasStateUpdatedAt: workspace.canvasStateUpdatedAt ?? workspace.updatedAt,
                canvasState: normalizeWorkspaceCanvasState(workspace.canvasState),
            }

            if (beforePublish) {
                beforePublish(normalizedWorkspace)
                // One task lets the requests started above reach the socket
                // before the render takes the main thread.
                await new Promise(resolve => setTimeout(resolve, 0))

                if (superseded())
                    return
            }

            measureWorkspaceOpen(
                'render',
                workspaceId,
                () => workspaceStore.completeWorkspaceLoad(normalizedWorkspace),
            )
        } catch (error) {
            if (superseded())
                return

            console.error('Failed to load workspace:', error)
            workspaceStore.failWorkspaceLoad(error)
        }
    }

    // Loads the user's workspace trees into the store the side panel shows.
    public async getUserWorkspaceTree(): Promise<void> {
        try {
            const trees: any = await servicesStore.getData('nats')!.request(
                WORKSPACE_SUBJECTS.GET_USER_WORKSPACE_TREE,
                { token: await this.config.auth.getTokenSilently() },
            )

            if (
                !trees
                || trees.error
                || !Array.isArray(trees.organizations)
            )
                throw new Error(trees?.error ?? 'WORKSPACE_TREE_UNAVAILABLE')

            workspaceTreeStore.replaceAll(trees)
        } catch (error) {
            console.error('Failed to load the workspace tree:', error)
        }
    }

    public updateCanvasState({
        workspaceId,
        canvasState,
        persistViewport = false,
    }: {
        workspaceId: string
        canvasState: CanvasState
        persistViewport?: boolean
    }): void {
        this.canvasSessions.get(workspaceId).persistence.update(canvasState, persistViewport)
    }

    public async repairComposition(
        workspaceId: string,
        nodeId: string,
        replacement: CompositionReplacement,
    ): Promise<void> {
        await this.replaceComposition(
            workspaceId,
            nodeId,
            replacement,
            true,
        )
    }

    public async upgradeComposition(
        workspaceId: string,
        nodeId: string,
        replacement: CompositionReplacement,
    ): Promise<void> {
        await this.replaceComposition(
            workspaceId,
            nodeId,
            replacement,
            false,
        )
    }

    private async replaceComposition(
        workspaceId: string,
        nodeId: string,
        replacement: CompositionReplacement,
        repair: boolean,
    ): Promise<void> {
        const session = this.canvasSessions.get(workspaceId)
        await session.drain()
        const client = this.collaboration.get(workspaceId)

        if (
            !client
            || client.canvasId !== session.canvasId
            || workspaceStore.getData('workspaceId') !== workspaceId
        )
            throw new Error('CANVAS_COLLABORATION_UNAVAILABLE')

        const revision = workspaceStore.getData('canvasStateUpdatedAt')
        const current = workspaceStore.getData('canvasState')?.nodes.find(node => node.nodeId === nodeId)

        if (
            !current
            || current.type !== 'composition'
            || !Number.isSafeInteger(revision)
        )
            throw new Error('CANVAS_NODE_NOT_FOUND')

        const next: CompositionCanvasNode = {
            ...current,
            composition: {
                ...current.composition,
                pin: replacement.pin,
                configuration: replacement.configuration,
                ...(replacement.deploymentId === undefined ? {} : { deploymentId: replacement.deploymentId ?? undefined }),
            },
        }
        await client.writeComposition(
            next,
            revision!,
            repair,
        )
    }

    public async runCanvasMembershipMutation<Result>({
        workspaceId,
        mutation,
    }: {
        workspaceId: string
        mutation: () => Promise<Result>
    }): Promise<Result> {
        return await this.canvasSessions.get(workspaceId).persistence.runMembershipMutation(mutation)
    }

    public adoptAuthoritativeCanvasState({
        workspaceId,
        canvasState,
        canvasStateUpdatedAt,
    }: {
        workspaceId: string
        canvasState: CanvasState
        canvasStateUpdatedAt: number
    }): void {
        this.canvasSessions.get(workspaceId).persistence.adoptAuthoritative({
            canvasState,
            version: {
                updatedAt: canvasStateUpdatedAt,
                canvasStateUpdatedAt,
            },
        })
    }
}

export default WorkspaceService
