import {
    HumanMessage,
    SystemMessage,
} from '@langchain/core/messages'
import {
    type MediaPipelineContext,
    type MediaPipelinePromptModelPort,
} from '@lixpi/capability-system/backend'
import {
    isAnthropicBedrockModelId,
    type AgentGraphModelSpec,
    type RunnerInferenceRequest,
    type RunnerInferenceResult,
} from '@lixpi/agent-runtime/wire'
import {
    pricingForCalledInferenceProvider,
    type ProviderUsageClient,
} from '@lixpi/usage-reporter'
import AiModel from '../models/ai-model.ts'
import { AgentExecutionScope } from '../llm/agent/agent-execution-scope.ts'
import { AgentModelRun } from '../llm/agent/agent-model-authority.ts'
import { AgentModelCalls } from '../llm/agent/agent-model-calls.ts'
import { AgentModelSnapshot } from '../llm/agent/agent-model-snapshot.ts'
import { resolveAgentReasoningOptions } from '../llm/agent/agent-reasoning-options.ts'
import { AgentPayloadStore } from '../llm/agent/agent-payload-store.ts'
import { AgentContext } from '../llm/agent/agent-context.ts'
import {
    type ConversationRepository,
} from '../llm/agent/conversation-repository.ts'
import {
    createRunnerInferenceScope,
    dispatchRunnerInference,
} from '../llm/agent/runner-inference-dispatch.ts'
import { getAgentRunnerCustomerId } from '../services/account-orchestration-options.ts'
import { RunnerAccountIdentity } from '../services/runner-account-identity.ts'
import { AccountRequestContext } from '../services/account-request-context.ts'

export class MediaPipelinePromptAdapter {
    constructor(
        private readonly repository: ConversationRepository,
        private readonly metrics: ProviderUsageClient,
    ) {}

    ports(): MediaPipelinePromptModelPort {
        return {
            validateModels: async (
                context,
                modelIds,
                preparation,
            ) => {
                const scope = await this.assertCurrent(context)
                const key = `PIPELINE_PROMPTS#${scope.turn.turnId}#${preparation.id}`
                const saved = await this.repository.read<{ inputHash: string }>(scope.owner.partition, key)

                if (
                    saved
                    && saved.inputHash !== preparation.inputHash
                )
                    throw new Error('PIPELINE_PROMPT_PREPARATION_CONFLICT')

                for (const modelId of modelIds) {
                    const profile = await this.profile(modelId)
                    await this.resolve(context, profile.modelVersion)
                }

                if (!saved)
                    await this.repository.commit([...await scope.owner.fences(scope.continuationEpoch), this.repository.put(
                        scope.owner.partition,
                        key,
                        { inputHash: preparation.inputHash },
                    )])
            },
            prepare: async (context, request) => {
                const scope = await this.assertCurrent(context)
                await AgentExecutionScope.assertReadTargets(
                    request.sources.map(source => source.assetId),
                )

                const payloads = new AgentPayloadStore(context.organizationId, context.conversationAssetId)
                const snapshot = await new AgentModelSnapshot(this.repository, payloads).load(
                    scope.owner,
                    {
                        selectionId: request.modelId,
                        profile: await this.profile(request.modelId),
                        executionRoute: 'bedrock',
                    },
                    version => this.resolve(context, version),
                    JSON.stringify(['pipeline-prompt', request.preparationId, request.modelId]),
                )
                const { profile } = snapshot
                const sources = new AgentContext(
                    this.repository,
                    scope.owner,
                    {
                        ...scope.turn,
                        references: request.sources.map(
                            source =>
                                ({
                                    assetId: source.assetId,
                                    role: ['image', 'video', 'audio'].includes(source.kind)
                                        ? 'media'
                                        : source.kind === 'text'
                                            ? 'content'
                                            : 'artifact',
                                    revision: source.revision,
                                    ...(source.blobHash ? { blobHash: source.blobHash } : {}),
                                    ...(source.documentVersion ? { documentVersion: source.documentVersion } : {}),
                                    ...(source.renditionId ? { renditionId: source.renditionId } : {}),
                                    acquiredBy: 'explicit',
                                    relationshipPath: [source.assetId],
                                }),
                        ),
                    },
                    payloads,
                )
                await sources.assertSources()
                const model: AgentGraphModelSpec = {
                    route: snapshot.executionRoute,
                    profile,
                    ...resolveAgentReasoningOptions(
                        profile,
                        request.modelId,
                        scope.turn.settings.models.reasoningOptions?.configGroups,
                    ),
                    maxTokens: Math.min(profile.maxCompletionSize, 4096),
                }
                const receipts = new AgentModelRun({
                    spec: model,
                    route: {
                        read: async () => snapshot.resolvedModelId,
                        pin: async () => snapshot.resolvedModelId,
                    },
                    calls: new AgentModelCalls(
                        scope.owner,
                        this.repository,
                        payloads,
                        this.metrics,
                        scope.continuationEpoch,
                    ),
                })
                const messages = await sources.modelMessages(
                    [new SystemMessage(request.systemPrompt), new HumanMessage({
                        id: request.preparationId,
                        content: `${request.userPrompt}\n\n${await sources.pinned()}`,
                    })],
                    profile.inferenceCapabilities,
                )
                const result = await this.infer(
                    context,
                    {
                        operation: 'pipeline-prompt',
                        input: {
                            model,
                            messages,
                            resolvedModelId: snapshot.resolvedModelId,
                        },
                    },
                    receipts,
                    async () => await sources.assertSources(),
                )
                const prompt = result.operation === 'pipeline-prompt'
                    && result.value?.status === 'completed'
                    ? result.value.prompt
                    : undefined

                if (
                    typeof prompt !== 'string'
                    || !prompt.trim()
                    || prompt.length > 10000
                )
                    throw new Error('PIPELINE_PREPARED_PROMPT_INVALID')

                return prompt
            },
        }
    }

    private async assertCurrent(context: MediaPipelineContext) {
        AccountRequestContext.assertActive()
        const scope = await AgentExecutionScope.authorize('plan')
        const { owner } = scope
        const { job } = owner

        if (
            context.userId !== job.userId
            || context.organizationId !== job.organizationId
            || context.workspaceId !== job.workspaceId
            || context.conversationAssetId !== job.conversationAssetId
            || context.turnId !== scope.turn.turnId
            || context.runId !== (await owner.read()).run?.runId
            || context.epoch !== owner.epoch
            || context.continuationEpoch !== scope.continuationEpoch
        )
            throw new Error('PIPELINE_PROMPT_SCOPE_MISMATCH')

        return scope
    }

    private async resolve(
        context: MediaPipelineContext,
        modelVersion: string,
    ): Promise<string> {
        const result = await this.infer(
            context,
            {
                operation: 'bedrock-model-route',
                input: {
                    provider: 'anthropic',
                    modelVersion,
                },
            },
        )

        if (
            result.operation !== 'bedrock-model-route'
            || !isAnthropicBedrockModelId(result.value.resolvedModelId)
        )
            throw new Error('PIPELINE_REASONING_ROUTE_UNAVAILABLE')

        return result.value.resolvedModelId
    }

    private async infer(
        context: MediaPipelineContext,
        request: Extract<RunnerInferenceRequest, { operation: 'pipeline-prompt' | 'bedrock-model-route' }>,
        receipts?: AgentModelRun,
        assertSources?: () => Promise<void>,
    ): Promise<RunnerInferenceResult> {
        const scope = await this.assertCurrent(context)
        const { owner } = scope
        const { userId } = owner.job
        const identity = RunnerAccountIdentity.current(scope.turn.userId) ?? AccountRequestContext.current()?.account
        const customerId = identity?.subject === scope.turn.userId ? getAgentRunnerCustomerId(identity.identityKey) : userId
        let receiptStarted = false

        return await dispatchRunnerInference(
            {
                kind: 'inference',
                route: request.operation === 'pipeline-prompt' ? 'bedrock-pipeline-prompt' : 'bedrock-discovery',
                request,
            },
            {
                ...createRunnerInferenceScope(owner.abort.signal, customerId),
                heartbeat: owner.heartbeat,
            },
            {
                assertCurrent: async () => {
                    await this.assertCurrent(context)
                    await assertSources?.()
                },
                abandon: async () => await receipts?.abandon(),
                apply: async callback => {
                    if (
                        callback.operation === 'inference-model-receipt'
                        && receipts
                    ) {
                        const receipt = callback.callback

                        switch (receipt?.operation) {
                            case 'model-begin': {
                                if (receiptStarted)
                                    throw new Error('INFERENCE_OPERATION_SCOPE_DENIED')

                                receiptStarted = true

                                return await receipts.apply(receipt)
                            }
                            case 'model-observe':
                            case 'model-complete':
                            case 'model-fail':
                                return await receipts.apply(receipt)
                        }
                    }

                    if (
                        callback.operation !== 'inference-result'
                        || callback.result?.operation !== request.operation
                    )
                        throw new Error('INFERENCE_OPERATION_SCOPE_DENIED')

                    return undefined
                },
            },
        )
    }

    private async profile(modelId: string) {
        const scope = AgentExecutionScope.current()
        const available = await AiModel.getAvailableAiModels()
        const selected = scope.turn.settings.models.reasoningModelIds.length ? scope.turn.settings.models.reasoningModelIds : [available.defaultModels.reasoning]

        if (!selected.includes(modelId))
            throw new Error('PIPELINE_REASONING_MODEL_NOT_SELECTED')

        const meta = available.models.find(model => `${model.provider}:${model.model}` === modelId)

        if (
            !meta
            || meta.provider.toLowerCase() !== 'anthropic'
        )
            throw new Error('PIPELINE_REASONING_MODEL_UNAVAILABLE')

        const profile = await AiModel.getAiModel({
            provider: meta.provider,
            model: meta.model,
            omitPricing: false,
        })

        if (
            !profile
            || profile.inferenceProviderCalledByThePlatform !== 'aws-bedrock'
            || !pricingForCalledInferenceProvider(profile)
        )
            throw new Error('PIPELINE_REASONING_ROUTE_UNAVAILABLE')

        return {
            ...profile,
            inferenceProviderCalledByThePlatform: 'aws-bedrock' as const,
        }
    }
}
