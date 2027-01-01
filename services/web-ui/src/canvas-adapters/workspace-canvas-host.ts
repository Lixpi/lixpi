import {
    type WorkspaceCanvasHost,
} from '@lixpi/canvas-components/workspace'
import { NATS_SUBJECTS } from '@lixpi/constants'
import { withThemePreference } from '@lixpi/themes/browser'
import {
    type AuthClientInstance,
} from '@lixpi/auth-client'
import {
    type CanvasThemeSource,
} from '@lixpi/canvas-components/theme'
import { canvasThemeStore } from './canvas-theme.ts'
import { WorkspaceMediaAdapter } from './workspace-media.ts'
import { ConversationWorkspaceClient } from './conversation-workspace-client.ts'
import { createMediaModelBadge } from '@lixpi/ui-kit/components/media-model-badge'
import { createWorkspaceCanvasEditors } from './workspace-editors.ts'
import { createConversationProjectionFetch } from './conversation-projection.ts'
import { createCanvasConversationTransport } from './conversation-editor.ts'
import { subscribeCanvasMediaOperation } from './media-operation-events.ts'
import { createContextPreviewEnvironment } from './context-preview-environment.ts'
import { createExecutionTraceTimelineDetailAdapter } from '$src/components/executionTrace/index.ts'
import {
    applyMediaModelBadgeStyleProperties,
    resolveMediaModelBadgeConfig,
} from '$src/components/mediaModelBadge/mediaModelBadge.ts'
import {
    getAiModelIcon,
    getAiProviderIcon,
} from '@lixpi/prosemirror/frontend/editor'
import {
    capabilityArtifactFrontendRegistry,
    capabilityArtifactSharedRegistry,
    ensureCapabilityStyles,
} from '$src/installed-capabilities.ts'
import { settings } from '$src/settings.ts'
import { servicesStore } from '$src/stores/servicesStore.ts'
import {
    type AssetService,
} from '$src/services/asset-service.ts'
import { openWorkspaceExport } from '$src/utils/workspace-export.ts'
import { loadWorkspaceRouteData } from '$src/routes.ts'
import { createDefaultCapabilityCatalogClient } from '$src/services/capability-catalog-client.ts'
import { createPromptReferenceCatalogClient } from '$src/services/prompt-reference-catalog-client.ts'
import { describeMedia } from '$src/services/media-descriptor-service.ts'
import {
    cancelMediaGenerationRequest,
    getMediaGenerationRequest,
    replayMediaGenerationRequest,
    resolveMediaGenerationReference,
    startMediaGenerationVerification,
    stopAiChatMessageForThread,
} from '$src/services/ai-interaction-service.ts'
import { aiModelsStore } from '$src/stores/aiModelsStore.ts'
import { workspaceStore } from '$src/stores/workspaceStore.ts'
import { assetsStore } from '$src/stores/assetsStore.ts'
import { assetDocumentsStore } from '$src/stores/assetDocumentsStore.ts'
import { extractContentFromProseMirror } from '$src/utils/prosemirrorText.ts'

export type WorkspaceCanvasHostConfig = {
    assetService: AssetService
    auth: AuthClientInstance
    theme?: CanvasThemeSource
    // Opens a workspace route; the canvas uses it to follow a delegated
    // conversation back to its parent.
    openWorkspace?: (workspaceId: string) => void
}

export const createWorkspaceCanvasHost = ({
    assetService,
    auth,
    theme = canvasThemeStore,
    openWorkspace,
}: WorkspaceCanvasHostConfig): WorkspaceCanvasHost => {
    const apiBaseUrl = import.meta.env.VITE_API_URL || ''
    const userPortalUrl = import.meta.env.VITE_USER_PORTAL_URL

    return {
        resolveComposition: async (
            workspaceId,
            pin,
            signal,
        ) => {
            const nats = servicesStore.getData('nats')

            if (!nats)
                throw new Error('Composition registry unavailable')

            const token = await auth.getTokenSilently()
            signal?.throwIfAborted()
            const result = await nats.request(
                NATS_SUBJECTS.WORKSPACE_SUBJECTS.COMPOSITIONS.RESOLVE,
                {
                    token,
                    workspaceId,
                    pin,
                },
                15000,
                signal,
            ) as {
                manifest?: Awaited<ReturnType<NonNullable<WorkspaceCanvasHost['resolveComposition']>>>
                error?: string
            }

            if (!result.manifest)
                throw new Error('Composition unavailable')

            return result.manifest
        },
        compositionRuntime: workspaceId => {
            const request = async (
                subject: string,
                payload: Record<string, unknown>,
                signal: AbortSignal,
            ): Promise<unknown> => {
                const nats = servicesStore.getData('nats')

                if (!nats)
                    throw new Error('Composition runtime unavailable')

                const token = await auth.getTokenSilently()
                signal.throwIfAborted()
                const response = await nats.request(
                    subject,
                    {
                        token,
                        workspaceId,
                        ...payload,
                    },
                    60000,
                    signal,
                ) as {
                    data?: unknown
                    base64?: string
                    error?: string
                }

                if (response.error)
                    throw new Error(response.error)

                return response.data ?? response.base64
            }

            return {
                principalId: auth.userStore.getData('userId'),
                repair: (nodeId, replacement) => servicesStore.getData('workspaceService')!.repairComposition(
                    workspaceId,
                    nodeId,
                    replacement,
                ),
                upgrade: (nodeId, replacement) => servicesStore.getData('workspaceService')!.upgradeComposition(
                    workspaceId,
                    nodeId,
                    replacement,
                ),
                loadArtifact: async (
                    pin,
                    path,
                    signal,
                ) => {
                    const data = await request(
                        NATS_SUBJECTS.WORKSPACE_SUBJECTS.COMPOSITIONS.RESOLVE,
                        {
                            pin,
                            path,
                        },
                        signal,
                    )

                    if (typeof data !== 'string')
                        throw new Error('Composition artifact unavailable')

                    return Uint8Array.from(
                        atob(data),
                        character => character.charCodeAt(0),
                    )
                },
                preview: async (input, signal) => {
                    const data = await request(
                        NATS_SUBJECTS.WORKSPACE_SUBJECTS.COMPOSITIONS.MANAGE,
                        {
                            action: 'runtime',
                            command: 'preview_composition_operation',
                            input,
                        },
                        signal,
                    ) as {
                        proposal?: unknown
                        proposalDigest?: string
                    } | undefined

                    if (
                        !data?.proposalDigest
                        || data.proposal === undefined
                    )
                        throw new Error('Composition operation preview unavailable')

                    return {
                        proposal: data.proposal,
                        proposalDigest: data.proposalDigest,
                    }
                },
                invoke: (input, signal) => request(
                    NATS_SUBJECTS.WORKSPACE_SUBJECTS.COMPOSITIONS.MANAGE,
                    {
                        action: 'runtime',
                        command: 'invoke_composition_operation',
                        input,
                    },
                    signal,
                ),
            }
        },
        createId: () => crypto.randomUUID(),
        openExternalUrl: url => void window.open(
            url,
            '_blank',
            'noopener,noreferrer',
        ),
        onOpenCapabilityLibrary: callback => {
            const listener = (event: Event): void => void callback((event as CustomEvent<{ workspaceId?: string }>).detail?.workspaceId)
            window.addEventListener('lixpi:open-capability-library', listener)

            return () => window.removeEventListener('lixpi:open-capability-library', listener)
        },
        settings,
        theme,
        loadingLayer: servicesStore.getData('loadingLayer') ?? undefined,
        editors: createWorkspaceCanvasEditors({
            assetService,
            auth,
        }),
        assets: {
            read: assetId => assetsStore.get(assetId),
            upsert: asset => assetsStore.upsert(asset),
            subscribe: changed => assetsStore.subscribe(changed),
            subscribeDocuments: changed => assetDocumentsStore.subscribe(changed),
            readDocument: (assetId, role) => assetDocumentsStore.get(assetId, role),
            create: request => assetService.create(request),
            get: (assetId, workspaceId) => assetService.get(assetId, workspaceId),
            refresh: (assetId, workspaceId) => assetService.refresh(assetId, workspaceId),
            hydrateArtifact: (assetId, workspaceId) => assetService.hydrateArtifact(assetId, workspaceId),
            loadWorkspaceAssets: workspaceId => assetService.loadWorkspaceAssets(workspaceId),
            ensureAssetsLoaded: assetIds => assetService.ensureAssetsLoaded(assetIds),
            updateMetadata: (
                assetId,
                revision,
                patch,
            ) => assetService.updateMetadata(
                assetId,
                revision,
                patch,
                workspaceStore.getData('workspaceId') ?? undefined,
            ),
            changeScope: (
                assetId,
                revision,
                scope,
                ownerId,
            ) => assetService.changeScope(
                assetId,
                revision,
                scope,
                ownerId,
            ),
            attestSubjectIdentity: (
                assetId,
                revision,
                classification,
            ) => assetService.attestSubjectIdentity(
                assetId,
                revision,
                classification,
            ),
            reviewGeneratedOutput: request => assetService.reviewGeneratedOutput(request),
            list: query => assetService.list(query),
            resumeDocument: request => assetService.resumeDocument(request),
            detach: request => assetService.detach(request),
        },
        generation: {
            connect: options => createCanvasConversationTransport(auth, options),
            fetchConversation: createConversationProjectionFetch(assetService),
            subscribe: subscribeCanvasMediaOperation,
            get: request => getMediaGenerationRequest(auth, request),
            replay: request => replayMediaGenerationRequest(auth, request),
            cancel: request => cancelMediaGenerationRequest(auth, request),
            resolveReference: request => resolveMediaGenerationReference(auth, request),
            startVerification: request => startMediaGenerationVerification(auth, request),
            stopConversation: request => stopAiChatMessageForThread(auth, request),
            describeMedia: request => describeMedia(auth, request),
        },
        conversations: new ConversationWorkspaceClient(
            auth,
            assetService,
            userPortalUrl ? scope => {
                const organizationId = workspaceStore.getData('organizationId')

                if (!organizationId)
                    return

                const url = new URL('/preferences', userPortalUrl)

                for (const [key, value] of Object.entries({
                    ...scope,
                    organizationId,
                }))
                    url.searchParams.set(
                        key,
                        String(value),
                    )

                window.open(
                    auth.createSessionHandoffUrl(
                        withThemePreference(
                            url.toString(),
                        ),
                    ),
                    '_blank',
                    'noopener,noreferrer',
                )
            } : undefined,
        ).ports,
        workspace: {
            artifacts: request => servicesStore.getData('workspaceService')!.artifacts(request),
            activeArtifact: () => workspaceStore.getData('activeArtifact') ?? null,
            openArtifact: (workspaceId, artifact) => servicesStore.getData('workspaceService')!.openArtifact(workspaceId, artifact),
            organizationId: () => workspaceStore.getData('organizationId'),
            userId: () => auth.userStore.getData('userId'),
            loadingStatus: () => workspaceStore.getMeta('loadingStatus'),
            subscribe: changed => workspaceStore.subscribe(
                ({
                    meta,
                    data,
                }) => changed({
                    loadingStatus: meta.loadingStatus,
                    error: data.error,
                }),
            ),
            reload: loadWorkspaceRouteData,
            exportArchive: workspaceId => openWorkspaceExport({
                workspaceId,
                apiBaseUrl,
                getToken: () => auth.getTokenSilently(),
                window,
            }),
            ...(openWorkspace
                ? {
                    // The conversation controller restores the active
                    // conversation from this key when the workspace opens.
                    openConversation: (workspaceId: string, conversationAssetId: string) => {
                        try {
                            localStorage.setItem(`lixpi:conversation-active:${auth.userStore.getData('userId')}:${workspaceId}`, conversationAssetId)
                        } catch {
                            // The workspace still opens; it selects its usual conversation.
                        }

                        openWorkspace(workspaceId)
                    },
                }
                : {}),
        },
        models: {
            read: () => aiModelsStore.getData() ?? [],
            subscribe: changed => aiModelsStore.subscribe(changed),
            modelIcon: getAiModelIcon,
            providerIcon: getAiProviderIcon,
            createBadge: options => createMediaModelBadge(
                resolveMediaModelBadgeConfig(options),
            ),
            styleBadge: applyMediaModelBadgeStyleProperties,
        },
        capabilities: {
            frontend: capabilityArtifactFrontendRegistry,
            shared: capabilityArtifactSharedRegistry,
            ensureStyles: ensureCapabilityStyles,
            catalog: (workspaceId, organizationId) => createDefaultCapabilityCatalogClient(
                auth,
                auth.userStore,
                workspaceId,
                organizationId,
            ),
            promptCatalog: (workspaceId, organizationId) => createPromptReferenceCatalogClient(
                auth,
                workspaceId,
                organizationId,
            ),
        },
        media: new WorkspaceMediaAdapter({
            apiBaseUrl,
            getToken: () => auth.getTokenSilently(),
            getAsset: assetId => assetsStore.get(assetId),
            fetch,
        }),
        contextEnvironment: sources => createContextPreviewEnvironment(auth, sources),
        extractText: content => extractContentFromProseMirror(typeof content === 'string'
            || content && typeof content === 'object'
            ? content
            : '').text,
        traceDetail: createExecutionTraceTimelineDetailAdapter,
        storage: {
            getItem: key => localStorage.getItem(key),
            setItem: (key, value) => localStorage.setItem(key, value),
        },
        debugEnabled: () => {
            try {
                return localStorage.getItem('lixpi.debug.workspaceCanvas') === '1'
            } catch {
                return false
            }
        },
    }
}
