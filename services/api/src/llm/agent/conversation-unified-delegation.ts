import { createHash } from 'node:crypto'
import {
    validateJsonSchemaValue,
    type CapabilityAgentRegistration,
} from '@lixpi/capability-system/backend'
import {
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    type ConversationAttemptIdentity,
    type ConversationEventPayloads,
} from '@lixpi/constants'
import { AgentExecutionScope } from './agent-execution-scope.ts'
import { conversationPayloadHash } from './conversation-protocol.ts'
import { AgentToolInvocation } from './agent-tool-invocation.ts'
import {
    type AgentRegistry,
} from './agent-registry.ts'
import {
    type ConversationRepository,
} from './conversation-repository.ts'
import {
    type ConversationOwner,
} from './conversation-owner.ts'

type DelegationEvent = ConversationEventPayloads['session.delegation.changed']
type Destination = DelegationEvent['destination']

const routes = {
    workspace: {
        name: 'delegate_to_workspace',
        id: 'workspaceId',
        task: 'instruction',
    },
    expert: {
        name: 'delegate_expert',
        id: 'expertName',
        task: 'task',
    },
    session: {
        name: 'delegate_session_task',
        id: 'participantRef',
        task: 'instruction',
    },
} satisfies Record<Destination, {
    name: string
    id: string
    task: string
}>

export const unifiedDelegationSchema = (destinations: Destination[] = ['workspace', 'expert', 'session']): Record<string, unknown> => ({
    type: 'object',
    additionalProperties: false,
    required: ['destination', 'destinationId', 'instruction', 'parameters'],
    properties: {
        destination: { enum: destinations },
        destinationId: {
            type: 'string',
            minLength: 1,
            maxLength: 256,
        },
        instruction: {
            type: 'string',
            minLength: 1,
            maxLength: 16000,
        },
        parameters: {
            type: 'object',
            additionalProperties: true,
        },
    },
})

const unifiedDelegationInput = (
    destination: Destination,
    input: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> => ({
    ...input.parameters as Record<string, unknown>,
    [routes[destination].id]: String(input.destinationId),
    [routes[destination].task]: input.instruction,
})

export const resolveUnifiedDelegation = (
    input: Readonly<Record<string, unknown>>,
    destinations: Destination[] = ['workspace', 'expert', 'session'],
) => {
    const requested = input.destination
    const destination = destinations.find(item => item === requested)

    if (
        !destination
        || !validateJsonSchemaValue(
            unifiedDelegationSchema(destinations),
            input,
        ).valid
    )
        throw new Error('CONVERSATION_DELEGATION_UNAVAILABLE')

    return {
        destination,
        destinationId: String(input.destinationId),
        route: routes[destination].name,
        parameters: unifiedDelegationInput(destination, input),
    }
}

export const delegationResult = (result: unknown): Record<string, unknown> => {
    if (typeof result === 'string') {
        try {
            return delegationResult(
                JSON.parse(result),
            )
        } catch {
            return {}
        }
    }

    return result
        && typeof result === 'object'
        ? result as Record<string, unknown>
        : {}
}

export class ConversationUnifiedDelegation {
    constructor(
        private readonly repository: ConversationRepository,
        private readonly owner: ConversationOwner,
        private readonly registry: () => AgentRegistry,
        private readonly attemptId?: string,
    ) {}

    tool(): CapabilityAgentRegistration {
        return {
            kind: 'tool',
            name: 'delegate',
            intent: 'inspect',
            operationFamilies: [],
            retainResults: true,
            description: 'Delegate work to a sub-workspace agent, domain expert, or conversation participant. Workspace parameters include access (read or act). Expert parameters include sourceAssetIds and optional arguments. Session parameters include tierBand (minTierId and maxTierId) and classificationReason.',
            schema: unifiedDelegationSchema(),
            execute: async input => await this.invoke(input),
        }
    }

    async invoke(
        input: Readonly<Record<string, unknown>>,
        origin?: ConversationAttemptIdentity,
    ): Promise<unknown> {
        const {
            destination,
            destinationId,
            route,
            parameters,
        } = resolveUnifiedDelegation(input)
        const registry = this.registry()
        const entry = registry.view().get(route)

        if (
            !entry
            || entry.kind !== 'tool'
            || !('execute' in entry)
            || !validateJsonSchemaValue(entry.schema, parameters).valid
            || !(await registry.authorize(route, parameters))
        )
            throw new Error('CONVERSATION_DELEGATION_UNAVAILABLE')

        const invocationId = AgentToolInvocation.current()
        const call = {
            invocationId,
            participantId: origin?.participantId ?? CONVERSATION_DEFAULT_PARTICIPANT_ID,
            destination,
            destinationId,
            attemptId: origin?.attemptId ?? this.attemptId,
        }
        await this.record(
            {
                ...call,
                state: 'assigned',
            },
            conversationPayloadHash([destination, parameters]),
        )

        try {
            const result = await entry.execute(parameters, await AgentExecutionScope.actionContext(route))
            const record = delegationResult(result)
            const operationId = typeof record.operationId === 'string' ? record.operationId : undefined
            const taskId = typeof record.taskRef === 'string' ? record.taskRef : undefined
            const state = record.status === 'pending'
                || record.status === 'queued'
                ? 'pending'
                : record.status === 'error'
                    || record.status === 'failed'
                    || record.status === 'rejected'
                    ? 'failed'
                    : 'completed'
            await this.record({
                ...call,
                state,
                operationId,
                taskId,
            })

            return result
        } catch (error) {
            await this.record({
                ...call,
                state: 'failed',
            })

            throw error
        }
    }

    async settle(
        operationId: string,
        result: unknown,
    ): Promise<void> {
        const pending = await this.repository.read<DelegationEvent>(this.owner.partition, `DELEGATION_OPERATION#${operationId}`)

        if (
            pending?.state !== 'pending'
            || pending.operationId !== operationId
        )
            return

        const status = delegationResult(result).status
        await this.record({
            ...pending,
            state: status === 'error'
                || status === 'failed'
                || status === 'cancelled'
                ? 'failed'
                : 'completed',
        })
    }

    private async record(
        event: DelegationEvent,
        fingerprint?: string,
    ): Promise<void> {
        const meta = await this.owner.read()
        const id = createHash('sha256')
            .update(
                JSON.stringify([meta.run?.runId, event.invocationId, event.state]),
            )
            .digest('hex')
        const key = `DELEGATION_INTERACTION#${id}`

        const existing = await this.repository.read<DelegationEvent & { fingerprint?: string }>(this.owner.partition, key)

        if (existing) {
            if (
                existing.participantId !== event.participantId
                || existing.destination !== event.destination
                || existing.destinationId !== event.destinationId
                || (existing.fingerprint && fingerprint && existing.fingerprint !== fingerprint)
            )
                throw new Error('CONVERSATION_IDEMPOTENCY_CONFLICT')

            return
        }

        await this.owner.event(
            'session.delegation.changed',
            event,
            () => [
                this.repository.put(
                    this.owner.partition,
                    key,
                    {
                        ...event,
                        ...(fingerprint ? { fingerprint } : {}),
                    },
                ),
                ...(event.operationId ? [this.repository.replace(
                    this.owner.partition,
                    `DELEGATION_OPERATION#${event.operationId}`,
                    event,
                )] : []),
            ],
        )
    }
}
