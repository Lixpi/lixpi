import { logAgentTurnTiming } from '@lixpi/agent-runtime/turn-timing'
import {
    type MeasuredUsage,
    type ProviderUsageClient,
} from '@lixpi/usage-reporter'
import { AccountRequestContext } from '../../services/account-request-context.ts'
import {
    type ConversationOwner,
} from './conversation-owner.ts'
import {
    type ConversationRepository,
} from './conversation-repository.ts'
import { conversationPayloadHash } from './conversation-protocol.ts'
import {
    type AgentPayload,
    type AgentPayloadPort,
} from './agent-payload-store.ts'

type ModelCall = {
    callId: string
    runId?: string
    invocationId?: string
    revision: number
    inputHash: string
    modelId: string
    state: 'prepared' | 'authorized' | 'submitted' | 'completed' | 'failed' | 'unknown'
    authorizationId?: string
    providerRequestId?: string
    usage?: MeasuredUsage
    response?: AgentPayload
    error?: string
    occurredAt: string
}

export type AgentModelCallRequest = {
    invocationId?: string
    requestKey: string
    modelId: string
    estimatedUnits: number
}

export type AgentModelCallInput<T> = AgentModelCallRequest & {
    invoke: (observe: (
        usage: MeasuredUsage,
        providerRequestId: string,
    ) => void) => Promise<T>
}

// A request this owner allowed to leave. Whoever sends it reports back through
// the same object, so a lost report leaves a submitted receipt.
export type AgentSubmittedModelCall = {
    callId: string
    receipt: ModelCall
    usage?: MeasuredUsage
    providerRequestId?: string
    settle: () => Promise<void>
}

export type AgentModelCallBegin =
    | {
        status: 'submitted'
        call: AgentSubmittedModelCall
    }
    | {
        status: 'completed'
        response: unknown
    }

const rejectedStatuses = new Set([
    400,
    401,
    403,
    404,
    413,
    422,
    429,
])

// The call receipt precedes the network request. A submitted call without a
// recorded response is ambiguous and must never be paid for a second time.
export class AgentModelCalls {
    constructor(
        private readonly owner: ConversationOwner,
        private readonly repository: ConversationRepository,
        private readonly payloads: AgentPayloadPort,
        private readonly metrics: ProviderUsageClient,
        private readonly continuationEpoch: number,
        private readonly waitForAuthorization: false | true | 'allowance' = false,
        private readonly usageSource: 'hosted' | 'runner-local' = 'hosted',
    ) {}

    async execute<T>(input: AgentModelCallInput<T>): Promise<T> {
        const begun = await this.begin(input)

        if (begun.status === 'completed')
            return begun.response as T

        const { call } = begun
        let result: T

        try {
            result = await input.invoke(
                (usage, providerRequestId) => this.observe(
                    call,
                    usage,
                    providerRequestId,
                ),
            )
        } catch (error) {
            await this.fail(call, (error as { status?: number })?.status)

            throw error
        }

        await this.complete(call, result)

        return result
    }

    observe(
        call: AgentSubmittedModelCall,
        usage: MeasuredUsage,
        providerRequestId: string,
    ): void {
        call.usage = usage
        call.providerRequestId = providerRequestId
    }

    async complete(
        call: AgentSubmittedModelCall,
        response: unknown,
    ): Promise<void> {
        const sk = `MODEL#${call.callId}`

        try {
            const prepared = await this.payloads.prepare(
                'json',
                Buffer.from(
                    JSON.stringify(response),
                ),
                sk,
            )
            call.receipt = await this.update(
                call.receipt,
                {
                    state: 'completed',
                    response: prepared.payload,
                    ...this.measurement(call),
                },
                prepared.operations,
            )
        } catch (error) {
            await this.recordFailure(
                call,
                'unknown',
                'AGENT_MODEL_CALL_OUTCOME_UNKNOWN',
            )

            throw error
        } finally {
            await call.settle()
        }
    }

    // Returns the saved outcome. Only a definitive provider rejection proves
    // that the request cost nothing.
    async fail(
        call: AgentSubmittedModelCall,
        status?: number,
    ): Promise<'AGENT_MODEL_REQUEST_REJECTED' | 'AGENT_MODEL_CALL_OUTCOME_UNKNOWN'> {
        const rejected = !call.usage
            && status !== undefined
            && rejectedStatuses.has(status)
        const code = rejected ? 'AGENT_MODEL_REQUEST_REJECTED' : 'AGENT_MODEL_CALL_OUTCOME_UNKNOWN'

        if (rejected)
            call.usage = {
                promptTokens: 0,
                completionTokens: 0,
            }

        try {
            await this.recordFailure(
                call,
                rejected ? 'failed' : 'unknown',
                code,
            )
        } finally {
            await call.settle()
        }

        return code
    }

    // An admitted request that nobody was told to send.
    async withdraw(call: AgentSubmittedModelCall): Promise<void> {
        call.usage = {
            promptTokens: 0,
            completionTokens: 0,
        }

        try {
            await this.recordFailure(
                call,
                'failed',
                'AGENT_MODEL_CALL_NOT_SUBMITTED',
            )
        } finally {
            await call.settle()
        }
    }

    async begin(input: AgentModelCallRequest): Promise<AgentModelCallBegin> {
        const startedAt = performance.now()

        if ((this.usageSource === 'runner-local') !== input.modelId.startsWith('local:'))
            throw new Error('AGENT_MODEL_BILLING_ROUTE_INVALID')

        const meta = await this.owner.read()

        if (!meta.run)
            throw new Error('CONVERSATION_RUN_REQUIRED')

        const inputHash = conversationPayloadHash({
            runId: meta.run.runId,
            instructionRevision: meta.run.instructionRevision,
            ...(input.invocationId ? { invocationId: input.invocationId } : {}),
            requestKey: input.requestKey,
            modelId: input.modelId,
        })
        const callId = `agent-${inputHash}`
        const sk = `MODEL#${callId}`
        let receipt = await this.repository.read<ModelCall>(this.owner.partition, sk)

        if (receipt?.response) {
            await this.settle(receipt)

            return {
                status: 'completed',
                response: JSON.parse(
                    Buffer.from(await this.payloads.read(receipt.response)).toString('utf8'),
                ),
            }
        }

        if (
            receipt
            && ['submitted', 'unknown'].includes(receipt.state)
        ) {
            await this.settle(receipt)

            throw new Error('AGENT_MODEL_CALL_OUTCOME_UNKNOWN')
        }

        if (receipt?.state === 'failed') {
            await this.settle(receipt)

            throw new Error(receipt.error ?? 'AGENT_MODEL_CALL_FAILED')
        }

        await this.assertNoUncertainCall(meta.run.runId, input.invocationId)

        if (!receipt) {
            receipt = {
                callId,
                runId: meta.run.runId,
                ...(input.invocationId ? { invocationId: input.invocationId } : {}),
                inputHash,
                modelId: input.modelId,
                revision: 1,
                state: 'prepared',
                occurredAt: new Date().toISOString(),
            }
            const prepare = this.repository.put(
                this.owner.partition,
                sk,
                receipt,
            )

            try {
                await this.owner.consumeBudget(
                    'modelCalls',
                    this.continuationEpoch,
                    [prepare],
                    meta.run,
                )
            } catch (error) {
                const committed = await this.repository.read<ModelCall>(this.owner.partition, sk)

                if (committed?.inputHash !== inputHash)
                    throw error

                return await this.begin(input)
            }
        }

        let authorizationId = receipt.authorizationId
        let authorizationError: string | undefined
        const call: AgentSubmittedModelCall = {
            callId,
            receipt,
            settle: AccountRequestContext.prepareCleanup(async () => {
                if (call.usage)
                    await this.settle({
                        ...call.receipt,
                        ...(authorizationId ? { authorizationId } : {}),
                        usage: call.usage,
                        providerRequestId: call.providerRequestId ?? `agent:${callId}`,
                    })
            }),
        }

        try {
            if (
                receipt.state === 'prepared'
                && this.usageSource === 'runner-local'
            )
                receipt = await this.update(receipt, { state: 'authorized' })

            const needsAuthorization = receipt.state === 'prepared'
                || (
                this.usageSource === 'hosted'
                && this.metrics.enabled
                && receipt.state === 'authorized'
                && !authorizationId
            )

            if (needsAuthorization) {
                const authorization = await this.metrics.authorizeRequest({
                    orgId: this.owner.job.organizationId,
                    userId: this.owner.job.userId,
                    workspaceId: this.owner.job.workspaceId,
                    workflowId: callId,
                    model: input.modelId,
                    modality: 'tokens',
                    estimatedUnits: input.estimatedUnits,
                })

                if (!authorization.authorized)
                    authorizationError = authorization.reason === 'authorization_unavailable'
                        ? 'AGENT_MODEL_AUTHORIZATION_UNAVAILABLE'
                        : authorization.reason === 'invalid_request'
                            ? 'AGENT_MODEL_AUTHORIZATION_INVALID_REQUEST'
                            : 'AGENT_MODEL_CALL_NOT_AUTHORIZED'
                else if (
                    this.metrics.enabled
                    && !authorization.authorizationId
                )
                    authorizationError = 'AGENT_MODEL_AUTHORIZATION_UNAVAILABLE'

                if (
                    authorizationError
                    && (this.waitForAuthorization === true || (this.waitForAuthorization === 'allowance' && authorization.reason === 'request_denied'))
                    && authorizationError !== 'AGENT_MODEL_AUTHORIZATION_INVALID_REQUEST'
                )
                    throw new Error('AGENT_MODEL_AUTHORIZATION_PENDING')

                if (authorizationError)
                    throw new Error(authorizationError)

                authorizationId = authorization.authorizationId
                receipt = await this.update(
                    receipt,
                    {
                        state: 'authorized',
                        ...(authorizationId ? { authorizationId } : {}),
                    },
                )
            }

            await this.owner.fences(this.continuationEpoch)
            AccountRequestContext.assertActive()
            receipt = await this.update(receipt, { state: 'submitted' })
            // Check again after authorization, immediately before submission.
            await this.owner.fences(this.continuationEpoch)
            AccountRequestContext.assertActive()
            call.receipt = receipt
            logAgentTurnTiming(
                'model-admitted',
                {
                    turnId: meta.run.turnId,
                    callId,
                },
                performance.now() - startedAt,
            )

            return {
                status: 'submitted',
                call,
            }
        } catch (error) {
            if (
                error instanceof Error
                && error.message === 'AGENT_MODEL_AUTHORIZATION_PENDING'
            )
                throw error

            const usage = {
                promptTokens: 0,
                completionTokens: 0,
            }

            try {
                // A lost storage acknowledgement may have committed the
                // authorization or submission marker. Read its revision
                // before fencing a definitive non-submission receipt.
                const latest = await this.repository.read<ModelCall>(this.owner.partition, sk)
                call.receipt = await this.update(
                    latest ?? receipt,
                    {
                        state: 'failed',
                        error: authorizationError ?? 'AGENT_MODEL_CALL_NOT_SUBMITTED',
                        ...(authorizationId ? { authorizationId } : {}),
                        usage,
                    },
                )
                call.usage = usage
            } catch {
                const latest = await this.repository.read<ModelCall>(this.owner.partition, sk)

                if (
                    latest?.state === 'failed'
                    && latest.error === 'AGENT_MODEL_CALL_NOT_SUBMITTED'
                ) {
                    call.receipt = latest
                    call.usage = usage
                }
            }

            await call.settle()

            throw error
        }
    }

    private measurement(call: AgentSubmittedModelCall): Pick<ModelCall, 'usage' | 'providerRequestId'> {
        return {
            ...(call.usage ? { usage: call.usage } : {}),
            ...(call.providerRequestId ? { providerRequestId: call.providerRequestId } : {}),
        }
    }

    private async recordFailure(
        call: AgentSubmittedModelCall,
        state: 'failed' | 'unknown',
        error: string,
    ): Promise<void> {
        try {
            call.receipt = await this.update(
                call.receipt,
                {
                    state,
                    error,
                    ...this.measurement(call),
                },
            )
        } catch {
            // An expired owner cannot write a response, but measured usage
            // still goes to the durable usage outbox through cleanup scope.
        }
    }

    // A changed prompt has a different request hash. It cannot turn an uncertain
    // submission into a new paid attempt. Separate experts have independent serial
    // model loops, so an active call in another invocation does not block this one.
    private async assertNoUncertainCall(
        runId: string,
        invocationId: string | undefined,
    ): Promise<void> {
        let after: string | undefined

        do {
            const page = await this.repository.query<ModelCall>(
                this.owner.partition,
                'MODEL#',
                {
                    after,
                    limit: 100,
                },
            )

            for (const receipt of page.items) {
                if (
                    receipt.runId !== runId
                    || receipt.invocationId !== invocationId
                    || !['submitted', 'unknown'].includes(receipt.state)
                )
                    continue

                await this.settle(receipt)

                throw new Error('AGENT_MODEL_CALL_OUTCOME_UNKNOWN')
            }

            after = page.cursor
        } while (after)
    }

    private async update(
        receipt: ModelCall,
        patch: Partial<ModelCall>,
        extra: Parameters<ConversationRepository['commit']>[0] = [],
    ): Promise<ModelCall> {
        const next = {
            ...receipt,
            ...patch,
            revision: receipt.revision + 1,
        }
        await this.repository.commit([
            ...await this.owner.fences(),
            this.repository.put(
                this.owner.partition,
                `MODEL#${receipt.callId}`,
                next,
                receipt.revision,
            ),
            ...extra,
        ])

        return next
    }

    private async settle(receipt: ModelCall): Promise<void> {
        if (
            !receipt.authorizationId
            || !receipt.usage
        )
            return

        const providerRequestId = receipt.providerRequestId ?? `agent:${receipt.callId}`
        const identity = {
            orgId: this.owner.job.organizationId,
            userId: this.owner.job.userId,
            workspaceId: this.owner.job.workspaceId,
            authorizationId: receipt.authorizationId,
            workflowId: receipt.callId,
        }
        await this.metrics.recordUsage({
            ...identity,
            providerRequestId,
            workflowSeq: 1,
            model: receipt.modelId,
            modality: 'tokens',
            measuringUnit: 'tokens',
            usage: receipt.usage,
            occurredAt: receipt.occurredAt,
        })
        await this.metrics.completeRequest({
            ...identity,
            providerRequestIds: [providerRequestId],
        })
    }
}
