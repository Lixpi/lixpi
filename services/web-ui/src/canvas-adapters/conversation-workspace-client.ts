import {
    getNatsUserSubjectToken,
    NATS_SUBJECTS,
    type User,
    type AgentHarnessInventoryEntry,
    type AgentOrchestrationOptions,
    type ConversationEvent,
    type AgentOrchestrationParticipantScope,
} from '@lixpi/constants'
import {
    BrowserClaudeHandoff,
    type AuthClientInstance,
} from '@lixpi/auth-client'
import type NatsService from '@lixpi/nats-service'
import {
    type WorkspaceConversationPorts,
} from '@lixpi/canvas-components/workspace'

import { servicesStore } from '$src/stores/servicesStore.ts'
import { workspaceStore } from '$src/stores/workspaceStore.ts'
import { assetDocumentsStore } from '$src/stores/assetDocumentsStore.ts'
import {
    type AssetService,
} from '$src/services/asset-service.ts'

class ConversationRequestError extends Error {
    constructor(readonly code: string) {
        super(code)
    }
}

export class ConversationWorkspaceClient {
    readonly ports: WorkspaceConversationPorts

    constructor(
        private readonly auth: AuthClientInstance,
        assets: AssetService,
        openPreferences?: (scope: Omit<AgentOrchestrationParticipantScope, 'kind' | 'organizationId'> & { participantName: string }) => void,
    ) {
        const subjects = NATS_SUBJECTS.CONVERSATION_SUBJECTS
        const configuration = NATS_SUBJECTS.WORKSPACE_SUBJECTS.AGENT_CONFIGURATION
        this.ports = {
            activeArtifact: workspaceId => {
                const active = workspaceStore.getData('activeArtifact')

                if (
                    !active
                    || workspaceStore.getData('workspaceId') !== workspaceId
                )
                    return {}

                return active.kind === 'canvas' ? { canvasId: active.id } : { documentId: active.id }
            },
            agentConfiguration: {
                get: request => this.request(
                    configuration.GET,
                    request,
                    25_000,
                ),
                update: request => this.request(
                    configuration.UPDATE,
                    request,
                    25_000,
                ),
                decide: request => this.request(
                    configuration.DECIDE,
                    request,
                    25_000,
                ),
                cancel: request => this.request(
                    configuration.CANCEL,
                    request,
                    25_000,
                ),
            },
            rename: async (
                workspaceId,
                conversationAssetId,
                title,
            ) => {
                const asset = await assets.get(conversationAssetId, workspaceId)

                if ('error' in asset)
                    throw new Error(asset.error)

                const result = await assets.updateMetadata(
                    conversationAssetId,
                    asset.revision,
                    { title },
                    workspaceId,
                )

                if ('error' in result)
                    throw new Error(result.error)
            },
            create: request => this.request(subjects.CREATE, request),
            list: request => this.request(subjects.LIST, request),
            get: request => this.request(subjects.GET, request),
            messages: request => this.request(subjects.MESSAGES, request),
            submit: request => this.request(subjects.SUBMIT, request),
            settings: request => this.request(subjects.SETTINGS_UPDATE, request),
            stop: request => this.request(subjects.STOP, request),
            session: {
                participants: request => this.request(subjects.SESSION_PARTICIPANTS, request),
                status: request => this.request(subjects.SESSION_STATUS, request),
                activity: request => this.request(subjects.SESSION_ACTIVITY, request),
                nativeAgents: request => this.request(subjects.SESSION_ACTIVITY, request),
                nativeAgentActivity: request => this.request(subjects.SESSION_ACTIVITY, request),
                reports: request => this.request(subjects.SESSION_REPORTS, request),
                approvals: request => this.request(subjects.SESSION_APPROVALS, request),
                command: request => this.request(subjects.SESSION_COMMAND, request),
                revokeHistory: assetDocumentsStore.revokeConversation,
                openPreferences,
                browserAgent: new BrowserClaudeHandoff(
                    import.meta.env.VITE_API_URL,
                    document,
                    () => auth.userStore.getData('userId'),
                    () => auth.getTokenSilently(),
                    'session',
                ),
            },
            queue: request => this.request(subjects.QUEUE_UPDATE, request),
            replay: request => this.request(subjects.REPLAY, request),
            agentHarnessInventory: async () => {
                const { workspaceAgentInventory } = await this.request<{ workspaceAgentInventory?: AgentHarnessInventoryEntry[] }>(
                    NATS_SUBJECTS.USER_SUBJECTS.GET_USER,
                    { includeWorkspaceAgentInventory: true },
                    25_000,
                )

                if (!Array.isArray(workspaceAgentInventory))
                    throw new Error('The workspace agent inventory is unavailable.')

                return workspaceAgentInventory
            },
            enrolledAgentProfiles: async () => (await this.request<{ agentOrchestrationOptions: AgentOrchestrationOptions }>(
                NATS_SUBJECTS.USER_SUBJECTS.GET_USER,
                {
                    includeAgentOrchestrationOptions: true,
                },
            )).agentOrchestrationOptions,
            listLocalReasoningModels: async () => {
                const { conversationLocalModels } = await this.request<Pick<User, 'conversationLocalModels'>>(
                    NATS_SUBJECTS.USER_SUBJECTS.GET_USER,
                    { includeConversationLocalModels: true },
                )

                return conversationLocalModels ?? []
            },
            subscribe: (
                workspaceId,
                conversationAssetId,
                receive,
                reconnected,
            ) => {
                if (
                    !conversationAssetId
                    || /[.\s*>]/u.test(conversationAssetId)
                )
                    throw new Error('The conversation identity is invalid.')

                return this.subscribeStatus(
                    workspaceId,
                    conversationAssetId,
                    receive,
                    reconnected,
                )
            },
            subscribeWorkspace: (
                workspaceId,
                receive,
                reconnected,
            ) => this.subscribeStatus(
                workspaceId,
                '*',
                receive,
                reconnected,
            ),
        }
    }

    private subscribeStatus(
        workspaceId: string,
        conversationToken: string,
        receive: (event: ConversationEvent) => void,
        reconnected?: () => void,
    ): () => void {
        if (
            !workspaceId
            || /[.\s*>]/u.test(workspaceId)
        )
            throw new Error('The workspace identity is invalid.')

        const nats = servicesStore.getData('nats') as NatsService | null

        if (!nats)
            throw new Error('The conversation connection is unavailable.')

        const user = getNatsUserSubjectToken(
            this.auth.userStore.getData('userId'),
        )
        const subject = `${NATS_SUBJECTS.CONVERSATION_SUBJECTS.STATUS}.${user}.${workspaceId}.${conversationToken}`
        let subscription: ReturnType<NatsService['subscribe']> = null
        let closed = false
        let binding = 0
        const bind = () => {
            const current = ++binding
            subscription?.unsubscribe()
            subscription = nats.subscribe(subject, (event: ConversationEvent) => {
                if (
                    !closed
                    && current === binding
                )
                    receive(event)
            })

            return Boolean(subscription)
        }

        if (!bind())
            throw new Error('The conversation connection is unavailable.')

        const removeReconnect = nats.onReconnect(() => {
            if (
                !closed
                && bind()
            )
                reconnected?.()
        })

        return () => {
            closed = true
            removeReconnect()
            subscription?.unsubscribe()
        }
    }

    private async request<T>(
        subject: string,
        payload: object,
        timeout?: number,
    ): Promise<T> {
        const nats = servicesStore.getData('nats')

        if (!nats)
            throw new Error('The conversation connection is unavailable.')

        const input = {
            token: await this.auth.getTokenSilently(),
            ...payload,
        }
        const result = (timeout === undefined ? await nats.request(subject, input) : await nats.request(
            subject,
            input,
            timeout,
        )) as T | { error: unknown }

        if (!result)
            throw new Error('The conversation connection is unavailable.')

        if (
            result
            && typeof result === 'object'
            && 'error' in result
        ) {
            if (
                typeof result.error === 'string'
                && /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/u.test(result.error)
            )
                throw new ConversationRequestError(result.error)

            throw new Error(typeof result.error === 'string' ? result.error : JSON.stringify(result.error))
        }

        return result as T
    }
}
