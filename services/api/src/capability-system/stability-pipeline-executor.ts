import { createHash } from 'node:crypto'
import sharp from 'sharp'
import {
    buildMediaPipelineImageProvenance,
    createMediaPipelineImageHandler,
    type MediaPipelineContext,
    type MediaPipelineModelRoute,
    type MediaPipelineOperationHandler,
    type MediaPipelineOperationReceipt,
    type MediaPipelineOperationRequest,
} from '@lixpi/capability-system/backend'
import {
    NATS_SUBJECTS,
    type ConversationSourceSnapshot,
} from '@lixpi/constants'
import {
    pricingForCalledInferenceProvider,
    type ProviderUsageClient,
} from '@lixpi/usage-reporter'
import {
    DOCUMENT_TYPE,
    HeadlessProseMirrorEngine,
    PROSEMIRROR_SCHEMA_VERSION,
} from '@lixpi/prosemirror'
import AiModel from '../models/ai-model.ts'
import AssetModel, { publishAssetEvent } from '../models/asset.ts'
import BlobModel from '../models/blob.ts'
import { enqueueRenditionRetry } from '../services/asset-maintenance-queue.ts'
import { AccountRequestContext } from '../services/account-request-context.ts'
import { AgentExecutionScope } from '../llm/agent/agent-execution-scope.ts'
import {
    AgentOperations,
    type AgentOperationRecord,
} from '../llm/agent/agent-operations.ts'
import {
    AgentPayloadStore,
    type AgentPayloadPort,
} from '../llm/agent/agent-payload-store.ts'
import {
    type ConversationRepository,
} from '../llm/agent/conversation-repository.ts'
import {
    type StabilityBedrockOutput,
} from '@lixpi/agent-runtime/stability-image'
import {
    type RunnerInferenceRequest,
    type RunnerInferenceResult,
} from '@lixpi/agent-runtime/wire'
import {
    createRunnerInferenceScope,
    dispatchRunnerInference,
    RunnerInferenceSettlementRetry,
} from '../llm/agent/runner-inference-dispatch.ts'
import { getAgentRunnerCustomerId } from '../services/account-orchestration-options.ts'
import { RunnerAccountIdentity } from '../services/runner-account-identity.ts'
import { apiDocumentKinds } from '../prosemirror/document-kinds.ts'

const notSubmittedError = {
    code: 'STABILITY_REQUEST_NOT_SUBMITTED',
    message: 'The runner did not submit the image request.',
    recoverable: true,
}
const rejectedError = {
    code: 'STABILITY_REQUEST_REJECTED',
    message: 'The image provider rejected this request.',
    recoverable: false,
}
const unknownOutcomeError = {
    code: 'AGENT_OPERATION_OUTCOME_UNKNOWN',
    message: 'The image request outcome is unknown. It has not been repeated.',
    recoverable: false,
}

export class StabilityPipelineExecutor {
    constructor(
        private readonly repository: ConversationRepository,
        private readonly metrics: ProviderUsageClient,
    ) {}

    handler(): MediaPipelineOperationHandler {
        return createMediaPipelineImageHandler({
            ensure: request => this.ensure(request),
            read: (context, operationId) => this.read(context, operationId),
            cancel: async (_context, operationId) => {
                const ledger = this.ledger()
                const record = await ledger.get(operationId)

                if (
                    record
                    && ['prepared', 'authorized'].includes(record.state)
                ) {
                    const cancelled = await ledger.update(
                        record,
                        {
                            state: 'cancelled',
                            usage: { imageCount: 0 },
                        },
                        [],
                        false,
                    )
                    await ledger.settle(cancelled)
                }
            },
        })
    }

    async routes(): Promise<MediaPipelineModelRoute[]> {
        const available = await AiModel.getAvailableAiModels()
        const candidates = available.models.filter(model => model.provider.toLowerCase() === 'stability')
        const routes: MediaPipelineModelRoute[] = []

        for (const candidate of candidates) {
            const profile = await AiModel.getAiModel({
                provider: candidate.provider,
                model: candidate.model,
                omitPricing: false,
            })

            if (!profile)
                continue

            let ready = false

            if (profile.inferenceProviderCalledByThePlatform === 'aws-bedrock') {
                try {
                    await this.infer({
                        operation: 'bedrock-model-route',
                        input: {
                            provider: 'stability',
                            modelVersion: profile.modelVersion,
                        },
                    })
                    ready = true
                } catch {
                    // Route is unavailable until AWS access is restored.
                }
            }

            routes.push({
                modelId: `${profile.provider}:${profile.model}`,
                operationKeys: ['image.generate'],
                inputKinds: [],
                outputKinds: ['image'],
                inferenceProviderCalledByThePlatform: profile.inferenceProviderCalledByThePlatform,
                adapterReady: true,
                credentialsReady: ready,
                regionReady: ready,
                pricingReady: Boolean(pricingForCalledInferenceProvider(profile)?.image),
            })
        }

        return routes
    }

    private ledger(): AgentOperations {
        return new AgentOperations(
            AgentExecutionScope.current().owner,
            this.repository,
            this.metrics,
        )
    }

    private async infer(
        request: RunnerInferenceRequest,
        accept?: (result: RunnerInferenceResult) => Promise<void>,
        beforeSubmit?: (callId: string) => Promise<void>,
    ): Promise<RunnerInferenceResult> {
        const execution = AgentExecutionScope.current()
        const { owner } = execution
        const identityKey = (RunnerAccountIdentity.current(owner.job.userId) ?? AccountRequestContext.current()?.account)?.identityKey
        const assertCurrent = async (): Promise<void> => {
            AccountRequestContext.assertActive()
            await owner.fences(execution.continuationEpoch)
        }

        await assertCurrent()
        let submission: Promise<void> | undefined
        let terminalReceived = false
        let submissionAdmitted = false

        return await dispatchRunnerInference(
            {
                kind: 'inference',
                route: request.operation === 'stability-image' ? 'stability-bedrock' : 'bedrock-discovery',
                request,
            },
            {
                ...createRunnerInferenceScope(owner.abort.signal, identityKey ? getAgentRunnerCustomerId(identityKey) : ''),
                heartbeat: owner.heartbeat,
            },
            {
                assertCurrent,
                apply: async callback => {
                    if (callback.operation === 'inference-begin') {
                        if (
                            request.operation !== 'stability-image'
                            || callback.estimatedUnits !== 1
                            || submission
                            || terminalReceived
                            || !beforeSubmit
                            || typeof callback.callId !== 'string'
                            || !/^[a-f0-9]{48}$/u.test(callback.callId)
                        )
                            throw new Error('INFERENCE_OPERATION_SCOPE_DENIED')

                        submission = (async () => {
                            await assertCurrent()
                            await beforeSubmit(callback.callId)
                            await assertCurrent()
                            submissionAdmitted = true
                        })()
                        await submission

                        return { callId: callback.callId }
                    }

                    if (
                        callback.operation !== 'inference-result'
                        || callback.result?.operation !== request.operation
                    )
                        throw new Error('INFERENCE_OPERATION_SCOPE_DENIED')

                    if (callback.result.operation === 'stability-image') {
                        terminalReceived = true
                        await submission?.catch(() => undefined)

                        if (
                            callback.result.value?.status !== 'not-submitted'
                            && !submissionAdmitted
                        )
                            throw new Error('INFERENCE_OPERATION_SCOPE_DENIED')
                    }

                    if (accept)
                        await accept(callback.result)
                    else
                        await assertCurrent()
                },
            },
        )
    }

    private payloads(context: MediaPipelineContext): AgentPayloadPort {
        return new AgentPayloadStore(context.organizationId, context.conversationAssetId)
    }

    private async read(
        context: MediaPipelineContext,
        operationId: string,
    ): Promise<MediaPipelineOperationReceipt | undefined> {
        const ledger = this.ledger()
        let record = await ledger.get(operationId)

        if (!record)
            return undefined

        if (
            record.response
            && record.state !== 'succeeded'
            && record.state !== 'failed'
        ) {
            const request = JSON.parse(
                Buffer.from(await this.payloads(context).read(record.request)).toString('utf8'),
            ) as MediaPipelineOperationRequest
            const response = JSON.parse(
                Buffer.from(await this.payloads(context).read(record.response)).toString('utf8'),
            ) as StabilityBedrockOutput
            record = await this.commitOutput(
                request,
                record,
                response,
            )
        } else if (record.state === 'submitted')
            record = await ledger.update(
                record,
                {
                    state: 'outcome-unknown',
                    error: {
                        code: 'AGENT_OPERATION_OUTCOME_UNKNOWN',
                        message: 'The image request ended before a durable result was recorded.',
                        recoverable: false,
                    },
                },
                [],
                false,
            )

        await ledger.settle(record)

        return this.receipt(record)
    }

    private async ensure(request: MediaPipelineOperationRequest): Promise<MediaPipelineOperationReceipt> {
        const scope = await AgentExecutionScope.authorize('execute', ['image'])
        const ledger = this.ledger()
        const stored = await ledger.get(request.operationId)

        if (
            stored
            && !['prepared', 'authorized'].includes(stored.state)
        )
            return (await this.read(request.context, request.operationId))!

        if (
            Object.keys(request.inputs).length
            || request.node.operationKey !== 'image.generate'
        )
            throw new Error('STABILITY_PIPELINE_REFERENCE_CONTROL_UNAVAILABLE')

        const id = request.node.modelId ?? ''
        const preferences = scope.turn.settings.models

        if (
            preferences.imageModelIds.length
            && !preferences.imageModelIds.includes(id)
        )
            throw new Error('PIPELINE_IMAGE_MODEL_NOT_SELECTED')

        let pinnedSize: string | undefined

        for (const group of preferences.imageOptions?.configGroups?.filter(group => group.modelIds.includes(id)) ?? [])
            for (const [key, value] of Object.entries(group.values)) {
                if (key !== 'imageSize')
                    throw new Error(`PIPELINE_IMAGE_CONTROL_UNSUPPORTED:${key}`)

                if (
                    pinnedSize
                    && pinnedSize !== value
                )
                    throw new Error('PIPELINE_IMAGE_PREFERENCE_CONFLICT')

                pinnedSize = value
            }

        pinnedSize ??= preferences.imageOptions?.imageSize

        if (
            pinnedSize
            && pinnedSize !== 'auto'
            && pinnedSize !== request.node.parameters.imageSize
        )
            throw new Error('PIPELINE_IMAGE_PREFERENCE_CONFLICT')

        const separator = id.indexOf(':')
        const provider = id.slice(0, separator)
        const model = id.slice(separator + 1)
        const profile = await AiModel.getAiModel({
            provider,
            model,
            omitPricing: false,
        })

        if (
            !profile
            || provider.toLowerCase() !== 'stability'
            || profile.inferenceProviderCalledByThePlatform !== 'aws-bedrock'
            || !pricingForCalledInferenceProvider(profile)?.image
        )
            throw new Error('STABILITY_PIPELINE_ROUTE_UNAVAILABLE')

        const prompt = request.node.parameters.prompt
        const imageSize = request.node.parameters.imageSize

        if (
            typeof prompt !== 'string'
            || !prompt.trim()
            || prompt.length > (profile.imagePromptMaxChars ?? 10000)
            || typeof imageSize !== 'string'
            || !profile.imageSizes?.some(size => size.value === imageSize)
        )
            throw new Error('STABILITY_PIPELINE_PARAMETERS_UNAVAILABLE')

        await this.infer({
            operation: 'bedrock-model-route',
            input: {
                provider: 'stability',
                modelVersion: stored?.providerModelVersion ?? profile.modelVersion,
            },
        })
        const payloads = this.payloads(request.context)
        const prepared = await payloads.prepare(
            'json',
            Buffer.from(
                JSON.stringify(request),
            ),
            `operation#${request.operationId}#request`,
        )
        const outputAssetId = `image-${createHash('sha256').update(request.operationId).digest('hex')}`
        const sourceSnapshots: ConversationSourceSnapshot[] = [...new Map(
            [...(request.sourceSnapshots ?? []).filter(source => source.kind !== 'image'), ...Object.values(request.inputs)].map(
                source => [source.sourceId, source],
            ),
        ).values()].map(
            source => ({
                assetId: source.assetId,
                role: ['image', 'video', 'audio'].includes(source.kind)
                    ? 'media'
                    : source.kind === 'text'
                        ? 'content'
                        : 'artifact',
                revision: source.revision,
                blobHash: source.blobHash!,
                ...(source.renditionId ? { renditionId: source.renditionId } : {}),
                ...(source.documentVersion ? { documentVersion: source.documentVersion } : {}),
                acquiredBy: 'explicit',
                relationshipPath: [source.assetId],
            }),
        )
        let record = await ledger.prepare(
            {
                operationId: request.operationId,
                conversationAssetId: request.context.conversationAssetId,
                turnId: request.context.turnId,
                runId: request.context.runId,
                responseMessageId: request.context.responseMessageId,
                operationKey: request.node.operationKey,
                executionId: request.executionId,
                stepId: request.node.nodeId,
                stepLabel: request.node.nodeId,
                inputHash: request.inputHash,
                sources: sourceSnapshots,
                state: 'prepared',
                epoch: request.context.epoch,
                continuationEpoch: request.context.continuationEpoch,
                modelId: id,
                providerModelVersion: profile.modelVersion,
                inferenceProvider: 'aws-bedrock',
                outputAssetIds: { image: outputAssetId },
                outputSources: {},
                request: prepared.payload,
                revision: 1,
                createdAt: Date.now(),
                updatedAt: Date.now(),
            },
            prepared.operations,
        )
        let observed: AgentOperationRecord | undefined
        let submissionId: string | undefined
        let submissionFailure: unknown
        let resultFingerprint: string | undefined
        const cleanup = AccountRequestContext.prepareCleanup(async () => {
            if (observed)
                await ledger.settle(observed)
        })
        let settlement: Promise<void> | undefined
        const settle = async (): Promise<void> => {
            const pending = (settlement ??= cleanup())

            try {
                await pending
            } catch (error) {
                if (settlement === pending)
                    settlement = undefined

                throw error
            }
        }
        const retryTerminal = async <T>(operation: () => Promise<T>): Promise<T> => {
            try {
                return await operation()
            } catch (error) {
                throw new RunnerInferenceSettlementRetry(error)
            }
        }
        record = await ledger.authorize(record)

        const matchesReceipt = (latest: AgentOperationRecord): boolean => latest.authorizationId === record.authorizationId
            && (!latest.providerSubmissionId || latest.providerSubmissionId === submissionId)

        try {
            const seed = (createHash('sha256').update(request.operationId).digest().readUInt32BE(0) % 4294967293) + 1
            const delivered = await this.infer(
                {
                    operation: 'stability-image',
                    input: {
                        modelVersion: record.providerModelVersion,
                        prompt,
                        imageSize,
                        seed,
                    },
                },
                async result => {
                    if (result.operation !== 'stability-image')
                        throw new Error('INFERENCE_OPERATION_SCOPE_DENIED')

                    const value = result.value

                    if (
                        !value
                        || !['completed', 'rejected', 'not-submitted', 'unknown'].includes(value.status)
                    )
                        throw new Error('STABILITY_INFERENCE_RESULT_INVALID')

                    if (
                        value.status === 'rejected'
                        && ![400, 401, 403, 404, 413, 422, 429].includes(value.httpStatusCode)
                    )
                        throw new Error('STABILITY_INFERENCE_RESULT_INVALID')

                    const output = value.status === 'completed' ? value.output : undefined

                    if (
                        value.status === 'completed'
                        && (
                            !output
                            || typeof output.imageBase64 !== 'string'
                            || output.imageBase64.length > 90_000_000
                            || typeof output.filtered !== 'boolean'
                            || (!output.filtered && !output.imageBase64)
                            || !Number.isSafeInteger(output.seed)
                            || typeof output.providerRequestId !== 'string'
                            || output.providerRequestId.length > 256
                        )
                    )
                        throw new Error('STABILITY_INFERENCE_RESULT_INVALID')

                    const bytes = output ? Buffer.from(
                        JSON.stringify({
                            imageBase64: output.imageBase64,
                            seed: output.seed,
                            providerRequestId: output.providerRequestId,
                            filtered: output.filtered,
                        }),
                    ) : undefined
                    const fingerprint = bytes
                        ? createHash('sha256').update(bytes).digest('hex')
                        : value.status === 'rejected'
                            ? `rejected:${value.httpStatusCode}`
                            : value.status

                    if (
                        resultFingerprint !== undefined
                        && resultFingerprint !== fingerprint
                    )
                        throw new Error('STABILITY_INFERENCE_RESULT_INVALID')

                    resultFingerprint = fingerprint
                    const latest = await retryTerminal(async () => await ledger.get(request.operationId))

                    if (
                        !latest
                        || !matchesReceipt(latest)
                    )
                        throw new Error('INFERENCE_OPERATION_SCOPE_DENIED')

                    record = latest

                    if (
                        value.status !== 'not-submitted'
                        && (!submissionId || record.providerSubmissionId !== submissionId)
                    )
                        throw new Error('INFERENCE_OPERATION_SCOPE_DENIED')

                    if (
                        value.status === 'not-submitted'
                        && submissionFailure !== undefined
                        && record.state === 'authorized'
                    )
                        return

                    if (
                        output
                        && bytes
                    ) {
                        if (
                            !['submitted', 'running'].includes(record.state)
                            || (record.response && record.response.hash !== fingerprint)
                        )
                            throw new Error('INFERENCE_OPERATION_SCOPE_DENIED')

                        const measurement = {
                            ...record,
                            usage: { imageCount: output.filtered ? 0 : 1 },
                            providerRequestId: output.providerRequestId || `agent-operation:${request.operationId}`,
                        }
                        observed = measurement

                        await retryTerminal(async () => {
                            try {
                                if (!record.response) {
                                    const response = await payloads.prepare(
                                        'json',
                                        bytes,
                                        `operation#${request.operationId}#response`,
                                    )
                                    record = await ledger.update(
                                        record,
                                        {
                                            response: response.payload,
                                            usage: measurement.usage,
                                            providerRequestId: measurement.providerRequestId,
                                            state: 'running',
                                        },
                                        response.operations,
                                        false,
                                    )
                                }
                            } finally {
                                await settle()
                            }
                        })

                        return
                    }

                    const failure = value.status === 'not-submitted'
                        ? notSubmittedError
                        : value.status === 'rejected'
                            ? rejectedError
                            : unknownOutcomeError
                    const state = value.status === 'unknown' ? 'outcome-unknown' : 'failed'
                    const terminal = record.state === state && record.error?.code === failure.code

                    if (
                        !terminal
                        && !['authorized', 'submitted'].includes(record.state)
                    )
                        throw new Error('INFERENCE_OPERATION_SCOPE_DENIED')

                    observed = state === 'failed' ? {
                        ...record,
                        usage: { imageCount: 0 },
                    } : undefined

                    await retryTerminal(async () => {
                        if (!terminal)
                            record = await ledger.update(
                                record,
                                {
                                    state,
                                    error: failure,
                                    ...(observed && { usage: observed.usage }),
                                },
                                [],
                                false,
                            )

                        await settle()
                    })
                },
                async callId => {
                    submissionId = callId

                    try {
                        await scope.owner.fences(request.context.continuationEpoch)
                        AccountRequestContext.assertActive()
                        record = await ledger.update(
                            record,
                            {
                                state: 'submitted',
                                providerSubmissionId: callId,
                            },
                        )
                    } catch (error) {
                        submissionFailure = error
                        const persisted = await ledger.get(request.operationId)

                        if (
                            persisted?.state !== 'submitted'
                            || persisted.providerSubmissionId !== callId
                            || !matchesReceipt(persisted)
                        )
                            throw error

                        record = persisted
                        submissionFailure = undefined
                    }
                },
            )

            if (delivered.operation !== 'stability-image')
                throw new Error('INFERENCE_OPERATION_SCOPE_DENIED')

            if (delivered.value.status !== 'completed') {
                if (
                    submissionFailure !== undefined
                    && record.state === 'authorized'
                )
                    throw submissionFailure

                return this.receipt(record)
            }

            if (
                record.state !== 'running'
                || !record.response
            )
                throw new Error('STABILITY_INFERENCE_RESULT_INVALID')

            record = await this.commitOutput(
                request,
                record,
                delivered.value.output,
            )

            return this.receipt(record)
        } catch (error) {
            const latest = await ledger.get(request.operationId)

            if (
                !latest
                || !matchesReceipt(latest)
            )
                throw error

            record = latest

            if (
                record.state === 'failed'
                || record.state === 'outcome-unknown'
            )
                return this.receipt(record)

            if (
                submissionFailure !== undefined
                && record.state === 'authorized'
            )
                throw submissionFailure

            if (record.response)
                throw error

            const notSubmitted = record.state === 'authorized'

            if (notSubmitted)
                observed = {
                    ...record,
                    usage: { imageCount: 0 },
                }

            record = await ledger.update(
                record,
                {
                    state: notSubmitted ? 'failed' : 'outcome-unknown',
                    error: notSubmitted ? notSubmittedError : unknownOutcomeError,
                    ...(observed && {
                        usage: observed.usage,
                        ...(observed.providerRequestId && { providerRequestId: observed.providerRequestId }),
                    }),
                },
                [],
                false,
            )

            return this.receipt(record)
        } finally {
            await settle()
        }
    }

    private async commitOutput(
        request: MediaPipelineOperationRequest,
        record: AgentOperationRecord,
        result: StabilityBedrockOutput,
    ): Promise<AgentOperationRecord> {
        const {
            owner,
            continuationEpoch,
        } = await AgentExecutionScope.authorize('execute', ['image'])
        owner.abort.signal.throwIfAborted()
        AccountRequestContext.assertActive()
        const ledger = this.ledger()

        if (result.filtered)
            return await ledger.update(
                record,
                {
                    state: 'failed',
                    error: {
                        code: 'STABILITY_CONTENT_FILTERED',
                        message: 'The provider did not return an image for this request.',
                        recoverable: true,
                    },
                },
                [],
                continuationEpoch,
            )

        const bytes = Buffer.from(result.imageBase64, 'base64')

        if (
            !bytes.length
            || bytes.length > 64 * 1024 * 1024
        )
            throw new Error('STABILITY_OUTPUT_SIZE_INVALID')

        const metadata = await sharp(bytes, { limitInputPixels: 16_777_216 }).metadata()

        if (
            metadata.format !== 'png'
            || !metadata.width
            || !metadata.height
        )
            throw new Error('STABILITY_OUTPUT_FORMAT_INVALID')

        const assetId = record.outputAssetIds.image
        const blob = await BlobModel.store({
            organizationId: request.context.organizationId,
            bytes,
            mimeType: 'image/png',
            description: 'Generated pipeline image',
        })
        const document = buildMediaPipelineImageProvenance(
            {
                ...request,
                inferenceProvider: record.inferenceProvider,
            },
            {
                assetId,
                blobHash: blob.blobHash,
                seed: result.seed,
            },
        )
        new HeadlessProseMirrorEngine({
            registry: apiDocumentKinds(),
            kindId: DOCUMENT_TYPE.ASSET_PROVENANCE,
            doc: document,
            version: 1,
        })
        const provenanceBytes = Buffer.from(
            JSON.stringify(document),
        )
        const provenance = await BlobModel.store({
            organizationId: request.context.organizationId,
            bytes: provenanceBytes,
            mimeType: 'application/json',
            description: 'Pipeline image provenance',
        })
        const now = Date.now()
        const prepared = await AssetModel.prepareCreate({
            assetId,
            organizationId: request.context.organizationId,
            title: String(request.node.parameters.prompt).slice(0, 120),
            scope: 'workspace',
            scopeOwnerId: request.context.workspaceId,
            originWorkspaceId: request.context.workspaceId,
            ownerUserId: request.context.userId,
            workspaceReference: {
                workspaceId: request.context.workspaceId,
                nodeIds: [],
                surfaceIds: [`conversation#${request.context.conversationAssetId}#operation#${request.operationId}#image`],
            },
            states: {
                lifecycle: 'active',
                media: 'processing',
                conversation: 'none',
                provenance: 'sealed',
            },
            generatedOutputReview: { status: 'candidate' },
            lineage: {
                sourceConversationAssetId: request.context.conversationAssetId,
                sourceAssetIds: record.sources.map(source => source.assetId),
                mediaRunId: record.operationId,
                mediaModelId: record.modelId,
                generationSeed: result.seed,
                promptFingerprint: record.inputHash,
            },
            documents: { provenance: {
                role: 'provenance',
                blobHash: provenance.blobHash,
                byteSize: provenanceBytes.byteLength,
                schemaVersion: PROSEMIRROR_SCHEMA_VERSION,
                version: 1,
                updatedAt: now,
                sealedAt: now,
            } },
            media: {
                kind: 'image',
                originalName: `${assetId}.png`,
                sourceMimeType: 'image/png',
                modelSafe: true,
                width: metadata.width,
                height: metadata.height,
                renditions: { original: {
                    name: 'original',
                    status: 'ready',
                    blobHash: blob.blobHash,
                    byteSize: bytes.byteLength,
                    mimeType: 'image/png',
                    width: metadata.width,
                    height: metadata.height,
                    updatedAt: now,
                } },
            },
        })
        const source: ConversationSourceSnapshot = {
            assetId,
            role: 'media',
            revision: prepared.asset.revision,
            blobHash: blob.blobHash,
            renditionId: 'original',
            acquiredBy: 'explicit',
            relationshipPath: [assetId],
        }
        owner.abort.signal.throwIfAborted()
        AccountRequestContext.assertActive()
        const fences = await owner.fences(continuationEpoch)
        const next = await ledger.update(
            record,
            {
                state: 'succeeded',
                outputSources: { image: source },
            },
            [
                ...prepared.operations.filter(operation => !fences.some(fence => fence.tableName === operation.tableName)),
                this.repository.put(
                    owner.partition,
                    `CREATED#${assetId}`,
                    {
                        assetId,
                        runId: request.context.runId,
                    },
                ),
            ],
            continuationEpoch,
        )
        publishAssetEvent(NATS_SUBJECTS.ASSET_SUBJECTS.EVENTS.CREATED, prepared.asset)
        await enqueueRenditionRetry({
            organizationId: request.context.organizationId,
            assetId,
            retryAttempt: 0,
        })
        await AgentExecutionScope.current().owner.event(
            'output.committed',
            {
                operationId: record.operationId,
                outputSlot: 'image',
                assetId,
            },
        )

        return next
    }

    private receipt(record: AgentOperationRecord): MediaPipelineOperationReceipt {
        return {
            operationId: record.operationId,
            inputHash: record.inputHash,
            state: record.state,
            outputs: Object.fromEntries(
                Object.entries(record.outputSources).map(
                    ([slot, source]) =>
                        [slot, {
                            sourceId: `source-${source.assetId}`,
                            assetId: source.assetId,
                            revision: source.revision,
                            kind: 'image',
                            blobHash: source.blobHash,
                            renditionId: source.renditionId,
                        }],
                ),
            ),
            ...(record.error ? { error: record.error } : {}),
        }
    }
}
