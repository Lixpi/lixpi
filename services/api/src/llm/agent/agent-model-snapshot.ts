import { createHash } from 'node:crypto'
import {
    type AgentModelProfile,
} from '@lixpi/agent-runtime/wire'
import {
    type ConversationRepository,
} from './conversation-repository.ts'
import {
    type ConversationOwner,
} from './conversation-owner.ts'
import {
    type AgentPayload,
    type AgentPayloadPort,
} from './agent-payload-store.ts'

export type AgentModelSelection = {
    selectionId: string
    profile: AgentModelProfile
    executionRoute: string
    resolvedModelId?: string
    localRevision?: string
}

type ModelSnapshot = AgentModelSelection & { resolvedModelId: string }

type ModelSelection = {
    key: string
    continuationEpoch: number
}

// The transport route and model controls are part of an accepted turn's state.
// Resolving them again after a crash could change the request fingerprint and
// bypass the receipt for a provider request whose outcome is still unknown.
export class AgentModelSnapshot {
    constructor(
        private readonly repository: ConversationRepository,
        private readonly payloads: AgentPayloadPort,
    ) {}

    async read(
        partition: string,
        turnId: string,
    ): Promise<ModelSnapshot | undefined> {
        return await this.readKey(partition, `MODEL_PROFILE#${turnId}`)
    }

    // The profile a turn already committed to, if it has sent a request.
    async find(
        owner: ConversationOwner,
        selection: AgentModelSelection,
        scope?: string,
    ): Promise<ModelSnapshot | undefined> {
        const {
            key,
            continuationEpoch,
        } = await this.selection(owner, scope)
        const snapshot = await this.readKey(owner.partition, key)

        if (!snapshot)
            return undefined

        if (
            snapshot.selectionId !== selection.selectionId
            || snapshot.profile.modelVersion !== selection.profile.modelVersion
            || snapshot.profile.model !== selection.profile.model
            || snapshot.profile.inferenceProviderCalledByThePlatform !== selection.profile.inferenceProviderCalledByThePlatform
            || snapshot.executionRoute !== selection.executionRoute
            || snapshot.localRevision !== selection.localRevision
            || (selection.resolvedModelId !== undefined && snapshot.resolvedModelId !== selection.resolvedModelId)
        )
            throw new Error('AGENT_REASONING_MODEL_CHANGED')

        await owner.fences(continuationEpoch)

        return snapshot
    }

    // Commits the endpoint id before the first request uses it. Concurrent
    // callers all receive the id that was saved first.
    async pin(
        owner: ConversationOwner,
        selection: AgentModelSelection,
        resolvedModelId: string,
        scope?: string,
    ): Promise<ModelSnapshot> {
        if (
            selection.resolvedModelId !== undefined
            && selection.resolvedModelId !== resolvedModelId
        )
            throw new Error('AGENT_MODEL_ROUTE_INVALID')

        const saved = await this.find(
            owner,
            selection,
            scope,
        )

        if (saved)
            return saved

        const {
            key,
            continuationEpoch,
        } = await this.selection(owner, scope)
        const created: ModelSnapshot = {
            selectionId: selection.selectionId,
            profile: structuredClone(selection.profile),
            executionRoute: selection.executionRoute,
            resolvedModelId,
            ...(selection.localRevision && { localRevision: selection.localRevision }),
        }
        const prepared = await this.payloads.prepare(
            'json',
            Buffer.from(
                JSON.stringify(created),
            ),
            key,
        )

        try {
            await this.repository.commit([
                ...await owner.fences(continuationEpoch),
                this.repository.put(
                    owner.partition,
                    key,
                    { payload: prepared.payload },
                ),
                ...prepared.operations,
            ])
        } catch (error) {
            const committed = await this.find(
                owner,
                selection,
                scope,
            )

            if (!committed)
                throw error

            return committed
        }

        return created
    }

    async load(
        owner: ConversationOwner,
        selection: AgentModelSelection,
        resolve: (modelVersion: string) => Promise<string>,
        scope?: string,
    ): Promise<ModelSnapshot> {
        return await this.find(
            owner,
            selection,
            scope,
        ) ?? await this.pin(
            owner,
            selection,
            selection.resolvedModelId ?? await resolve(selection.profile.modelVersion),
            scope,
        )
    }

    private async selection(
        owner: ConversationOwner,
        scope?: string,
    ): Promise<ModelSelection> {
        const run = (await owner.read()).run

        if (!run)
            throw new Error('CONVERSATION_RUN_REQUIRED')

        const suffix = scope === undefined ? '' : `#${createHash('sha256').update(scope).digest('hex')}`

        return {
            key: `MODEL_PROFILE#${run.turnId}${suffix}`,
            continuationEpoch: run.continuationEpoch,
        }
    }

    private async readKey(
        partition: string,
        key: string,
    ): Promise<ModelSnapshot | undefined> {
        const saved = await this.repository.read<{ payload: AgentPayload }>(partition, key)

        if (saved)
            return JSON.parse(
                Buffer.from(await this.payloads.read(saved.payload)).toString('utf8'),
            ) as ModelSnapshot

        return undefined
    }
}
