import {
    type ProviderRequestAuthorizationRequest,
    type ProviderRequestAuthorizationResult,
    type ProviderRequestCompletionRequest,
    type ProviderRequestCompletionResult,
    type ProviderUsageClient,
    type ProviderUsageRecordRequest,
    type ProviderUsageRecordResult,
} from '@lixpi/usage-reporter'
import { conversationPayloadHash } from './agent/conversation-protocol.ts'
import { RunnerInferenceSettlementRetry } from './agent/runner-inference-dispatch.ts'

type UsageIdentity = Pick<ProviderRequestAuthorizationRequest, 'orgId' | 'userId' | 'workspaceId'>
type Modality = ProviderRequestAuthorizationRequest['modality']

type Receipt = {
    model: string
    modality: Modality
    authorizationId?: string
    approved: boolean
    submitted: number
    recorded: Map<string, string>
    recording: Map<string, {
        fingerprint: string
        pending?: Promise<ProviderUsageRecordResult>
    }>
    completed: boolean
}

const maxRequests = 256
const maxAttempts = 32
const providerRequestId = /^[A-Za-z0-9][A-Za-z0-9.:_/-]{0,511}$/u
const workflowId = /^[0-9a-f-]{36}$/u
const numericUsage = new Set([
    'promptTokens',
    'completionTokens',
    'cachedTokens',
    'reasoningTokens',
    'imageCount',
    'durationSeconds',
    'videoTokens',
    'inputVideoSeconds',
])
const textUsage = new Set([
    'imageSize',
    'imageQuality',
    'resolution',
])

export class MediaUsageAuthority {
    private readonly receipts = new Map<string, Receipt>()
    private readonly authorizing = new Set<Promise<ProviderRequestAuthorizationResult>>()
    private closing = false

    constructor(
        private readonly client: ProviderUsageClient | undefined,
        private readonly identity: UsageIdentity,
        private readonly permitsModel: (
            model: string,
            modality: Modality,
        ) => boolean,
    ) {}

    async authorize(request: ProviderRequestAuthorizationRequest): Promise<ProviderRequestAuthorizationResult> {
        this.assertModel(
            request.workflowId,
            request.model,
            request.modality,
        )

        if (
            this.closing
            || this.receipts.has(request.workflowId)
            || this.receipts.size >= maxRequests
            || !Number.isSafeInteger(request.estimatedUnits)
            || request.estimatedUnits < 1
            || request.estimatedUnits > 1_000_000_000
        )
            throw new Error('MEDIA_WORKFLOW_PROVIDER_ADMISSION_DENIED')

        const receipt = this.reserve(
            request.workflowId,
            request.model,
            request.modality,
        )
        const pending = this.client?.authorizeRequest({
            ...request,
            ...this.identity,
        }) ?? Promise.resolve({ authorized: true })
        this.authorizing.add(pending)
        let result: ProviderRequestAuthorizationResult

        try {
            result = await pending
        } finally {
            this.authorizing.delete(pending)
        }

        if (result.authorized) {
            receipt.approved = true
            receipt.authorizationId = result.authorizationId
        }

        return result
    }

    submitted(
        flow: string,
        model: string,
        modality: Modality,
        authorizationId?: string,
    ): void {
        this.assertModel(
            flow,
            model,
            modality,
        )
        let receipt = this.receipts.get(flow)

        if (
            !receipt
            && !this.client?.enabled
            && this.receipts.size < maxRequests
        ) {
            receipt = this.reserve(
                flow,
                model,
                modality,
            )
            receipt.approved = true
        }

        if (
            this.closing
            || !receipt?.approved
            || receipt.completed
            || receipt.submitted >= maxAttempts
            || receipt.model !== model
            || receipt.modality !== modality
            || receipt.authorizationId !== authorizationId
        )
            throw new Error('MEDIA_WORKFLOW_PROVIDER_ADMISSION_DENIED')

        receipt.submitted++
    }

    async record(record: ProviderUsageRecordRequest): Promise<ProviderUsageRecordResult> {
        const receipt = this.receipts.get(record.workflowId)
        const supplementalImageUsage = receipt
            && ['tokens', 'image'].includes(receipt.modality)
            && ['tokens', 'image'].includes(record.modality)
            && this.permitsModel(record.model, 'image')

        if (
            !receipt?.submitted
            || receipt.completed
            || receipt.authorizationId !== record.authorizationId
            || receipt.model !== record.model
            || (receipt.modality !== record.modality && !supplementalImageUsage)
            || !providerRequestId.test(record.providerRequestId)
            || !Number.isSafeInteger(record.workflowSeq)
            || record.workflowSeq < 1
            || !record.usage
            || typeof record.usage !== 'object'
            || Array.isArray(record.usage)
            || !['tokens', 'images', 'seconds'].includes(record.measuringUnit)
            || (record.modality === 'tokens' && record.measuringUnit !== 'tokens')
            || (record.modality === 'image' && record.measuringUnit !== 'images')
            || !Number.isFinite(
                Date.parse(record.occurredAt),
            )
            || Object.entries(record.usage).some(
                ([key, value]) =>
                    (numericUsage.has(key) ? typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1_000_000_000 : !textUsage.has(key) || typeof value !== 'string' || value.length > 256),
            )
        )
            throw new Error('MEDIA_WORKFLOW_PROVIDER_SETTLEMENT_DENIED')

        const fingerprint = conversationPayloadHash({
            ...record,
            ...this.identity,
        })
        const previous = receipt.recorded.get(record.providerRequestId) ?? receipt.recording.get(record.providerRequestId)?.fingerprint

        if (
            previous
            && previous !== fingerprint
        )
            throw new Error('MEDIA_WORKFLOW_PROVIDER_SETTLEMENT_CONFLICT')

        if (receipt.recorded.has(record.providerRequestId))
            return { recorded: true }

        const inFlight = receipt.recording.get(record.providerRequestId)

        if (inFlight?.pending)
            return await inFlight.pending

        const measurement: {
            fingerprint: string
            pending?: Promise<ProviderUsageRecordResult>
        } = { fingerprint }
        receipt.recording.set(record.providerRequestId, measurement)
        measurement.pending = (async () => {
            try {
                // Persisted in the client's outbox before delivery is attempted.
                await this.client?.recordUsage({
                    ...record,
                    ...this.identity,
                })
                receipt.recorded.set(record.providerRequestId, fingerprint)

                return { recorded: true }
            } catch (error) {
                throw new RunnerInferenceSettlementRetry(error)
            } finally {
                measurement.pending = undefined
            }
        })()

        return await measurement.pending
    }

    async complete(request: ProviderRequestCompletionRequest): Promise<ProviderRequestCompletionResult> {
        const receipt = this.receipts.get(request.workflowId)

        if (
            !receipt
            || receipt.authorizationId !== request.authorizationId
            || !Array.isArray(request.providerRequestIds)
            || request.providerRequestIds.length !== receipt.recorded.size
            || [...receipt.recorded.keys()].some(id => !request.providerRequestIds.includes(id))
            || (receipt.submitted > 0 && receipt.recorded.size === 0)
        )
            throw new Error('MEDIA_WORKFLOW_PROVIDER_SETTLEMENT_DENIED')

        if (receipt.completed)
            return { completed: true }

        try {
            await this.client?.completeRequest({
                ...request,
                ...this.identity,
            })
        } catch (error) {
            throw new RunnerInferenceSettlementRetry(error)
        }

        receipt.completed = true

        return { completed: true }
    }

    async releaseUnused(): Promise<void> {
        this.closing = true
        await Promise.allSettled([...this.authorizing])

        for (const [flow, receipt] of this.receipts)
            if (
                receipt.authorizationId
                && !receipt.submitted
                && !receipt.completed
            )
                await this.complete({
                    ...this.identity,
                    workflowId: flow,
                    authorizationId: receipt.authorizationId,
                    providerRequestIds: [],
                })
    }

    private reserve(
        flow: string,
        model: string,
        modality: Modality,
    ): Receipt {
        const receipt = {
            model,
            modality,
            approved: false,
            submitted: 0,
            recorded: new Map<string, string>(),
            recording: new Map<string, {
                fingerprint: string
                pending?: Promise<ProviderUsageRecordResult>
            }>(),
            completed: false,
        }
        this.receipts.set(flow, receipt)

        return receipt
    }

    private assertModel(
        flow: string,
        model: string,
        modality: Modality,
    ): void {
        if (
            !workflowId.test(flow)
            || !this.permitsModel(model, modality)
        )
            throw new Error('MEDIA_WORKFLOW_PROVIDER_ADMISSION_DENIED')
    }
}
