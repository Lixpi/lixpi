import { createHash } from 'node:crypto'
import {
    validateJsonSchemaValue,
    type CapabilityModuleCatalog,
    type CompositionPolicyPort,
} from '@lixpi/capability-system/backend'
import {
    AGENT_OWNER_LEASE_MS,
    CONVERSATION_MCP_IMAGE_CHUNK_METHOD,
    activeAgentModelProfile,
    type ConversationAttemptIdentity,
    type ConversationParticipantBinding,
    type ConversationParticipant,
    type ConversationTurn,
    type ConversationTask,
} from '@lixpi/constants'
import {
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import { getAuthorizedCapabilityRecords } from '../models/capability.ts'
import {
    runnerSignInAllows,
    type BoundRunnerParticipant,
} from '../services/agent-runner-bindings.ts'
import {
    ConversationModelRouting,
    type ConversationModelProfileReader,
} from '../llm/agent/conversation-model-routing.ts'
import { ConversationNativeWorkerFundingLineage } from '../llm/agent/conversation-session.ts'
import { ConversationExternalDelegation } from '../llm/agent/conversation-external-delegation.ts'
import { ConversationApprovals } from '../llm/agent/conversation-approvals.ts'
import { AgentToolInvocation } from '../llm/agent/agent-tool-invocation.ts'
import {
    AgentToolImages,
    agentToolImageAttachmentId,
    agentToolImageProblem,
} from '../llm/agent/agent-tool-images.ts'
import {
    allowsWorkspaceToolImages,
    authorizeToolImageSources,
} from '../llm/agent/agent-tool-image-sources.ts'
import {
    type ConversationFileLocks,
} from '../llm/agent/conversation-file-locks.ts'
import {
    agentIntentAllows,
    assertLegacyMutationTargets,
    trustedCompositionIntent,
    type LegacyAgentIntent,
} from '../llm/agent/agent-execution-scope.ts'
import {
    authorizeConversationSource,
    AgentContext,
} from '../llm/agent/agent-context.ts'
import { conversationPayloadHash } from '../llm/agent/conversation-protocol.ts'
import {
    conversationAttemptFence,
    type ConversationExecutionPorts,
} from '../llm/agent/conversation-participant-execution.ts'
import {
    conversationPartition,
    conversationSessionKeys,
    isConversationGenerationOpen,
    isConversationParticipantTreeOpen,
    type ConversationMeta,
    type ConversationRepository,
    type ConversationStoredSessionIntent,
} from '../llm/agent/conversation-repository.ts'
import { CanvasToolScope } from './canvas-tool-scope.ts'
import { participantSkillResources } from './participant-mcp-skills.ts'
import {
    createConversationPeerTools,
    SESSION_ORCHESTRATION_FAMILY,
    type PeerCommandPort,
} from '../llm/agent/conversation-peer-tools.ts'
import {
    resolveUnifiedDelegation,
    unifiedDelegationSchema,
} from '../llm/agent/conversation-unified-delegation.ts'

const selectedSourceTool = {
    name: 'inspect_inputs',
    description: 'Read a bounded text excerpt of a reference selected on this addressed message. Use its exact referenceId.',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['referenceId'],
        properties: {
            referenceId: {
                type: 'integer',
                minimum: 1,
                maximum: 24,
            },
            offset: {
                type: 'integer',
                minimum: 0,
            },
            limit: {
                type: 'integer',
                minimum: 1,
                maximum: 12_000,
            },
        },
    },
}

const object = (value: unknown): value is Record<string,unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const digest = (value: unknown) => createHash('sha256').update(
    JSON.stringify(value),
).digest('hex')
type Receipt = {
    revision:number
    fingerprint:string
    output?:string
    readAssetIds?:string[]
    isError?:boolean
    imageAttachmentId?: string
}

export class ParticipantMcp {
    constructor(
        private readonly catalog:CapabilityModuleCatalog,
        private readonly repository:ConversationRepository,
        private readonly authorize:ConversationExecutionPorts['authorize'],
        private readonly authorizeSource = authorizeConversationSource,
        private readonly readSelectedSource = (
            context: AgentContext,
            assetId: string,
            offset?: number,
            limit?: number,
        ) => context.readSource(
            assetId,
            offset,
            limit,
        ),
        private readonly fileLocks?: ConversationFileLocks,
        private readonly modelProfile?: ConversationModelProfileReader,
        private readonly reviewComposition?: NonNullable<CompositionPolicyPort['review']>,
    ) {}

    async execute(
        binding: ConversationParticipantBinding & Partial<Pick<BoundRunnerParticipant, 'profileId' | 'userId' | 'billing' | 'claudeProfileScope' | 'codexProfileScope'>>,
        intent:ConversationStoredSessionIntent,
        identity:ConversationAttemptIdentity,
        request:unknown,
        peerCommand?: PeerCommandPort,
    ) {
        const rpc = object(request) ? request : {}
        const id = rpc.id
        const error = (
            code:number,
            message:string,
        ) => ({
            jsonrpc:'2.0',
            id:id ?? null,
            error:{
                code,
                message,
            },
        })
        const result = (value:unknown) => ({
            jsonrpc:'2.0',
            id,
            result:value,
        })

        if (
            rpc.jsonrpc !== '2.0'
            || !((typeof id === 'string' && id.length <= 128) || (typeof id === 'number' && Number.isSafeInteger(id)))
        )
            return error(-32600, 'Invalid request')

        const pk = conversationPartition(binding.organizationId, binding.conversationAssetId)
        const userId = intent.actorUserId!
        let sourcePartition = pk
        let sourceConversationAssetId = binding.conversationAssetId
        let privateSource: {
            participantId: string
            turnId: string
        } | undefined
        let boundTask: ConversationTask | undefined
        let expectedContextMode: ConversationTurn['settings']['contextMode'] | undefined
        const fences = async ():Promise<TransactOperation[]> => {
            const access = await this.authorize(
                binding.workspaceId,
                userId,
                true,
            )
            const meta = await this.repository.read<ConversationMeta>(pk, 'META')

            if (
                access.userId !== userId
                || access.organizationId !== binding.organizationId
                || access.workspaceId !== binding.workspaceId
                || !runnerSignInAllows(
                    binding,
                    userId,
                    access.account,
                )
                || !meta
                || (!privateSource && expectedContextMode !== undefined && expectedContextMode !== meta.settings.contextMode)
                || !isConversationGenerationOpen(meta, binding.sessionGeneration)
                || !(await isConversationParticipantTreeOpen(
                    this.repository,
                    pk,
                    meta,
                    binding.participantId,
                ))
            )
                throw new Error('PARTICIPANT_UNAVAILABLE')

            const sourceChecks: TransactOperation[] = []

            if (privateSource) {
                const parent = await this.repository.read<ConversationMeta>(sourcePartition, 'META')
                const worker = parent?.nativeSessionWorker

                if (
                    !parent
                    || !worker
                    || parent.ownerUserId !== userId
                    || parent.workspaceId !== binding.workspaceId
                    || parent.organizationId !== binding.organizationId
                    || parent.conversationAssetId !== sourceConversationAssetId
                    || (expectedContextMode !== undefined && expectedContextMode !== parent.settings.contextMode)
                    || worker.conversationAssetId !== binding.conversationAssetId
                    || worker.participantId !== privateSource.participantId
                    || worker.sessionGeneration !== binding.sessionGeneration
                )
                    throw new Error('PARTICIPANT_SOURCE_UNAVAILABLE')

                sourceChecks.push({
                    type: 'check',
                    tableName: this.repository.tableName,
                    key: {
                        pk: sourcePartition,
                        sk: 'META',
                    },
                    conditionExpression: '#revision = :revision',
                    expressionAttributeNames: { '#revision': 'revision' },
                    expressionAttributeValues: { ':revision': parent.revision },
                })
            }

            if (boundTask)
                sourceChecks.push({
                    type: 'check',
                    tableName: this.repository.tableName,
                    key: {
                        pk,
                        sk: conversationSessionKeys.task(boundTask.taskId),
                    },
                    conditionExpression: '#attempt = :attempt AND #assignee = :assignee AND #generation = :generation AND #state = :running AND attribute_not_exists(#correction)',
                    expressionAttributeNames: {
                        '#attempt': 'currentAttemptId',
                        '#assignee': 'assigneeParticipantId',
                        '#generation': 'sessionGeneration',
                        '#state': 'state',
                        '#correction': 'correction',
                    },
                    expressionAttributeValues: {
                        ':attempt': identity.attemptId,
                        ':assignee': binding.participantId,
                        ':generation': binding.sessionGeneration,
                        ':running': 'running',
                    },
                })

            const profileEvidence = ['userId', 'claudeProfileScope', 'codexProfileScope', 'billing'] as const
            const evidenceNames: Record<string, string> = {}
            const evidenceValues: Record<string, unknown> = {}
            const evidenceConditions: string[] = []

            for (const field of profileEvidence) {
                evidenceNames[`#${field}`] = field

                if (binding[field] === undefined)
                    evidenceConditions.push(`attribute_not_exists(#${field})`)
                else {
                    evidenceValues[`:${field}`] = binding[field]
                    evidenceConditions.push(`#${field} = :${field}`)
                }
            }

            const bindingFence: TransactOperation = {
                type: "check",
                tableName:this.repository.tableName,
                key:{
                    pk,
                    sk:`PARTICIPANT_BINDING#${binding.sessionGeneration}#${binding.participantId}`,
                },
                conditionExpression: [
                    '#runner = :runner',
                    '#instance = :instance',
                    '#profile = :profile',
                    '#end > :now',
                    'contains(#ops, :mcp)',
                    ...evidenceConditions,
                ].join(' AND '),
                expressionAttributeNames:{
                    "#runner":"runnerId",
                    "#instance":"instanceId",
                    "#profile":"profileId",
                    "#end":"leaseExpiresAt",
                    "#ops":"supportedOperations",
                    ...evidenceNames,
                },
                expressionAttributeValues:{
                    ":runner":binding.runnerId,
                    ":instance":binding.instanceId,
                    ":profile":binding.profileId,
                    ":now":Date.now(),
                    ":mcp":"mcp",
                    ...evidenceValues,
                },
            }

            return [...access.fences, ...sourceChecks, bindingFence,conversationAttemptFence(
                this.repository,
                pk,
                identity,
                Date.now(),
            ),{
                type:'check',
                tableName:this.repository.tableName,
                key:{
                    pk,
                    sk:'META',
                },
                conditionExpression:'#rev = :rev',
                expressionAttributeNames:{'#rev':'revision'},
                expressionAttributeValues:{':rev':meta.revision},
            }]
        }
        const assertCurrent = async () => void (await this.repository.commit(await fences()))

        try {
            await assertCurrent()
            const task = intent.kind === 'deliver-task'
                && intent.taskId
                ? await this.repository.read<ConversationTask>(
                    pk,
                    conversationSessionKeys.task(intent.taskId),
                )
                : undefined
            const sourceTurnId = task?.sessionGeneration === binding.sessionGeneration
                && task.assigneeParticipantId === binding.participantId
                ? task.sourceTurnId
                : undefined
            const turnId = intent.kind === 'deliver-message' ? intent.turnId : sourceTurnId

            if (
                task
                && sourceTurnId
            ) {
                const lineage = await new ConversationNativeWorkerFundingLineage(this.repository).delegatedSource(pk, task.taskId)
                const parent = lineage?.privateParent

                if (
                    parent
                    && (parent.userId !== userId || parent.turnId !== sourceTurnId)
                )
                    throw new Error('PARTICIPANT_SOURCE_UNAVAILABLE')

                if (parent?.conversationAssetId) {
                    sourceConversationAssetId = parent.conversationAssetId
                    sourcePartition = conversationPartition(binding.organizationId, sourceConversationAssetId)
                    privateSource = {
                        participantId: task.delegatorParticipantId,
                        turnId: sourceTurnId,
                    }
                }
            }

            const turn = turnId ? await this.repository.read<ConversationTurn>(sourcePartition, `TURN#${turnId}`) : undefined

            if (
                privateSource
                && (!turn || turn.userId !== userId || turn.turnId !== privateSource.turnId)
            )
                throw new Error('PARTICIPANT_SOURCE_UNAVAILABLE')

            if (
                task?.currentAttemptId === identity.attemptId
                && task.assigneeParticipantId === binding.participantId
            )
                boundTask = task

            expectedContextMode = turn?.contextModeSource === 'account' ? undefined : turn?.settings.contextMode
            await assertCurrent()
            const legacy = turn ? await this.repository.read<LegacyAgentIntent>(sourcePartition, `INTENT#${turn.turnId}`) : undefined
            const taskBound = intent.kind === 'deliver-task'
                && task?.sessionGeneration === binding.sessionGeneration
                && task.assigneeParticipantId === binding.participantId
                && task.currentAttemptId === identity.attemptId
                && task.state === 'running'
            const acceptedWork = taskBound
                || (intent.kind === 'deliver-message'
                && turn?.recipientParticipantId === binding.participantId && turn.userId === userId)
            const addressedTurn = intent.kind === 'deliver-message'
                && turn?.recipientParticipantId === binding.participantId
                && turn.userId === userId
                && turn.clientMessageId === intent.commandId
                && (!legacy || agentIntentAllows(legacy.intent, 'inspect'))
                ? turn
                : undefined
            const selectedSourceAvailable = Boolean(addressedTurn?.references.length)
            const canOrchestrate = (!legacy || (agentIntentAllows(legacy.intent, 'execute') && legacy.operationFamilies.includes(SESSION_ORCHESTRATION_FAMILY)))
                && (!turn?.delegation || (turn.delegation.access === 'act' && turn.delegation.allowedOperationFamilies.includes(SESSION_ORCHESTRATION_FAMILY)))
            const approvals = new ConversationApprovals(
                this.repository,
                {
                    authorize: this.authorize,
                    now: Date.now,
                },
            )
            const approver = {
                ...binding,
                userId,
                fences,
            }
            const peerTools = peerCommand
                && acceptedWork
                ? createConversationPeerTools(
                    this.repository,
                    {
                        current: async () => {
                            await assertCurrent()

                            return {
                                partition: pk,
                                sessionGeneration: binding.sessionGeneration,
                                participantId: binding.participantId,
                                origin: identity.attemptId,
                                parentTaskId: taskBound ? task?.taskId : undefined,
                                ...(intent.kind === 'deliver-message'
                                    && intent.recoveryOrigin
                                    && turn?.recipientParticipantId === binding.participantId
                                    && turn.sessionReportPickup
                                    && { recoveredReportPickupRef: turn.sessionReportPickup.wakeIntentSeq }),
                            }
                        },
                        callId: () => String(id),
                        ...(this.modelProfile ? { modelClasses: async () => {
                            const meta = await this.repository.read<ConversationMeta>(pk, 'META')

                            return (meta ? (await ConversationModelRouting.load(meta, this.modelProfile)).profile?.classes : undefined) ?? activeAgentModelProfile().classes
                        } } : {}),
                        command: peerCommand,
                        approvals: approvals.toolsForAssigner(async () => approver),
                        ...(this.fileLocks ? { fileLocks: {
                            list: async scope => await this.fileLocks!.list(scope.partition, scope.sessionGeneration),
                            mutate: async (scope, mutation) => await this.fileLocks!.mutate(
                                scope.partition,
                                binding,
                                identity.attemptId,
                                mutation,
                                assertCurrent,
                            ),
                        } } : {}),
                    },
                ).filter(tool => tool.intent === 'inspect' || canOrchestrate)
                : []

            const sessionDelegation = peerTools.find(tool => tool.name === 'delegate_session_task')

            const externalDelegation = taskBound
                && task
                && turn
                ? {
                    bridge: new ConversationExternalDelegation(this.repository),
                    scope: {
                        partition: pk,
                        identity,
                        task,
                        turn,
                        userId,
                        fences,
                    },
                }
                : undefined
            const destinations = externalDelegation ? (['session', 'workspace', 'expert'] as const) : (['session'] as const)

            if (sessionDelegation)
                peerTools.push({
                    ...sessionDelegation,
                    name: 'delegate',
                    description: externalDelegation
                        ? 'Delegate to a session participant, a sub-workspace agent, or an installed domain expert. Workspace parameters include access (read or act). Expert parameters include sourceAssetIds and optional arguments. Workspace and expert calls use the active funded parent turn. Use get_session_delegation to check their result.'
                        : 'Delegate to a session participant. Supply the participant reference and propose a tier band and its classification reason.',
                    schema: unifiedDelegationSchema([...destinations]),
                    execute: async input => {
                        const {
                            destination,
                            parameters,
                        } = resolveUnifiedDelegation(input, [...destinations])

                        if (
                            destination !== 'session'
                            && externalDelegation
                        )
                            return await externalDelegation.bridge.submit(
                                externalDelegation.scope,
                                String(id),
                                input,
                            )

                        if (!validateJsonSchemaValue(sessionDelegation.schema, parameters).valid)
                            throw new Error('CONVERSATION_DELEGATION_UNAVAILABLE')

                        return sessionDelegation.execute(parameters)
                    },
                })

            if (
                sessionDelegation
                && externalDelegation
            )
                peerTools.push({
                    ...sessionDelegation,
                    name: 'get_session_delegation',
                    description: 'Read the status or outcome of a workspace or specialist delegation requested during this attempt.',
                    intent: 'inspect',
                    operationFamilies: [],
                    schema: {
                        type: 'object',
                        required: ['delegationRef'],
                        additionalProperties: false,
                        properties: { delegationRef: {
                            type: 'string',
                            pattern: '^[a-f0-9]{64}$',
                        } },
                    },
                    execute: async input => await externalDelegation.bridge.status(
                        externalDelegation.scope,
                        String(input.delegationRef),
                    ),
                })

            const eligible = this.catalog
                .createAgentRegistry()
                .list().filter(entry => entry.kind === 'tool' && entry.externalSession && entry.owner.kind === 'module')
            const records = await getAuthorizedCapabilityRecords({
                capabilityIds:[...new Set(
                    eligible.flatMap(entry => entry.owner.kind === 'module' ? [entry.owner.capabilityId] : []),
                )],
                requester:{
                    userId,
                    organizationIds:[binding.organizationId],
                },
            })
            const tools = eligible.filter(
                entry =>
                    entry.kind === 'tool' &&
                    'execute' in entry &&
                    entry.owner.kind === 'module' &&
                    records.has(entry.owner.capabilityId) &&
                    (!legacy || (agentIntentAllows(legacy.intent, entry.intent) && (entry.intent !== "execute" || entry.operationFamilies.every(
                        family => legacy.operationFamilies.includes(family),
                    )))) &&
                    turn && (sourceTurnId || turn.recipientParticipantId === binding.participantId) &&
                    turn.userId === userId &&
                    (!turn.delegation || entry.intent === 'inspect' || (turn.delegation.access === 'act' && entry.operationFamilies.every(
                        family => turn.delegation!.allowedOperationFamilies.includes(family),
                    ))),
            )

            const createdAssetIds = new Set<string>()
            const readAssetIds = new Set<string>()
            const assetKey = (assetId: string) =>
                `MCP_ASSET#${digest([binding.sessionGeneration, binding.participantId, identity.attemptId, assetId])}`
            let nativeContext: Promise<AgentContext> | undefined
            const assertReadTargets = async (ids: readonly string[]) => {
                if (!turn)
                    throw new Error('PARTICIPANT_SOURCE_UNAVAILABLE')

                await assertCurrent()

                for (const assetId of ids) {
                    if (createdAssetIds.has(assetId)) {
                        readAssetIds.add(assetId)

                        continue
                    }

                    const source = turn.references.find(ref => ref.assetId === assetId)

                    if (source) {
                        const access = await this.authorize(
                            binding.workspaceId,
                            userId,
                            false,
                        )
                        await this.authorizeSource(
                            this.repository,
                            sourcePartition,
                            turn.turnId,
                            source,
                            access,
                        )
                    } else if ((await this.repository.read<{ assetId: string }>(
                        pk,
                        assetKey(assetId),
                    ))?.assetId !== assetId) {
                        if (!nativeContext) {
                            const context = new AgentContext(
                                this.repository,
                                {
                                    partition: sourcePartition,
                                    job: {
                                        organizationId: binding.organizationId,
                                        workspaceId: binding.workspaceId,
                                        conversationAssetId: sourceConversationAssetId,
                                        userId,
                                    },
                                    fences,
                                    read: assertCurrent,
                                },
                                turn,
                            )
                            nativeContext = (async () => {
                                await context.initialize()

                                return context
                            })()
                        }

                        await (await nativeContext).assertReadTarget(assetId)
                    }

                    readAssetIds.add(assetId)
                }
            }
            const imageScope = (signal: AbortSignal) => ({
                workspaceId: binding.workspaceId,
                organizationId: binding.organizationId,
                conversationAssetId: binding.conversationAssetId,
                userId,
                runId: identity.attemptId,
                continuationEpoch: identity.ownershipEpoch,
                signal,
                assertCurrent,
                assertReadTargets: async (assetIds: readonly string[], mode: 'context' | 'workspace') => await authorizeToolImageSources(
                    {
                        workspaceId: binding.workspaceId,
                        organizationId: binding.organizationId,
                        userId,
                    },
                    allowsWorkspaceToolImages(turn, !!task || !!privateSource),
                    assertReadTargets,
                    assetIds,
                    mode,
                ),
            })
            const toolCallId = (requestId: unknown) => digest([binding.sessionGeneration, binding.participantId, identity.attemptId, requestId])

            if (rpc.method === CONVERSATION_MCP_IMAGE_CHUNK_METHOD) {
                const params = object(rpc.params) ? rpc.params : {}

                if (
                    !acceptedWork
                    || typeof params.callRpcId !== 'string'
                    || !/^[a-f0-9]{64}$/u.test(params.callRpcId)
                    || typeof params.index !== 'number'
                    || !Number.isSafeInteger(params.index)
                )
                    return error(-32602, 'Tool image unavailable')

                const callId = toolCallId(params.callRpcId)
                const saved = await this.repository.read<Receipt>(pk, `MCP_EFFECT#${callId}`)

                if (
                    !saved?.imageAttachmentId
                    || saved.imageAttachmentId !== params.attachmentId
                    || saved.isError
                )
                    return error(-32602, 'Tool image unavailable')

                try {
                    const bytes = await new AgentToolImages().chunk(
                        imageScope(
                            AbortSignal.timeout(10_000),
                        ),
                        callId,
                        saved.imageAttachmentId,
                        params.index,
                    )

                    return result({
                        index: params.index,
                        data: Buffer.from(bytes).toString('base64'),
                    })
                } catch {
                    return error(-32001, 'Tool image unavailable')
                }
            }

            if (
                rpc.method === 'resources/list'
                || rpc.method === 'resources/read'
            ) {
                const uri = object(rpc.params) ? rpc.params.uri : undefined

                if (
                    rpc.method === 'resources/read'
                    && typeof uri !== 'string'
                )
                    return error(-32602, 'Resource URI required')

                const moduleIds = new Set(
                    tools.flatMap(entry => (entry.owner.kind === 'module' ? [entry.owner.moduleId] : [])),
                )

                return result(
                    await participantSkillResources(
                        this.catalog.createAgentRegistry().list(),
                        moduleIds,
                        userId,
                        binding.organizationId,
                        rpc.method === 'resources/read' ? String(uri) : undefined,
                    ),
                )
            }

            if (rpc.method === 'tools/list')
                return result({tools:[...(selectedSourceAvailable ? [selectedSourceTool] : []), ...peerTools.map(
                    tool => ({
                        name: tool.name,
                        description: tool.description,
                        inputSchema: tool.schema,
                    }),
                ), ...tools.flatMap(
                    entry => entry.kind === 'tool' ? [{
                        name:entry.name,
                        description:entry.description,
                        inputSchema:entry.schema,
                    }] : [],
                )]})

            if (rpc.method !== 'tools/call')
                return error(-32601, 'Unknown method')

            const params = object(rpc.params) ? rpc.params : {}

            if (params.name === selectedSourceTool.name) {
                const args = params.arguments

                if (
                    !addressedTurn
                    || !object(args)
                    || !validateJsonSchemaValue(selectedSourceTool.inputSchema, args).valid
                )
                    return error(-32602, 'Source selector unavailable')

                const referenceId = args.referenceId as number
                const source = addressedTurn.references[referenceId - 1]

                if (!source)
                    return error(-32602, 'Source selector unavailable')

                if (source.role === 'media')
                    return error(-32602, 'This tool provides text excerpts. A media representation requires a compatible Canvas tool.')

                const assertSelected = async () => {
                    await assertCurrent()
                    const access = await this.authorize(
                        binding.workspaceId,
                        userId,
                        false,
                    )

                    if (
                        access.userId !== userId
                        || access.organizationId !== binding.organizationId
                        || access.workspaceId !== binding.workspaceId
                    )
                        throw new Error('PARTICIPANT_UNAVAILABLE')

                    const current = await this.authorizeSource(
                        this.repository,
                        pk,
                        addressedTurn.turnId,
                        source,
                        access,
                    )

                    if (
                        current.revision !== source.revision
                        || current.blobHash !== source.blobHash
                    )
                        throw new Error('AGENT_SOURCE_CHANGED')
                }

                await assertSelected()
                const context = new AgentContext(
                    this.repository,
                    {
                        partition: pk,
                        job: {
                            organizationId: binding.organizationId,
                            workspaceId: binding.workspaceId,
                            conversationAssetId: binding.conversationAssetId,
                            userId,
                        },
                        fences,
                        read: assertCurrent,
                    },
                    {
                        ...addressedTurn,
                        references: [source],
                    },
                )
                const excerpt = await this.readSelectedSource(
                    context,
                    source.assetId,
                    args.offset as number | undefined,
                    args.limit as number | undefined,
                )
                await assertSelected()

                if (
                    !object(excerpt)
                    || typeof excerpt.text !== 'string'
                    || excerpt.text.length > (typeof args.limit === 'number' ? args.limit : 12_000)
                )
                    return error(-32602, 'Source excerpt unavailable')

                return result({ content: [{
                    type: 'text',
                    text: JSON.stringify({
                        referenceId,
                        text: excerpt.text,
                        ...(Number.isSafeInteger(excerpt.nextOffset) && { nextOffset: excerpt.nextOffset }),
                        ...(Number.isSafeInteger(excerpt.totalCharacters) && { totalCharacters: excerpt.totalCharacters }),
                    }),
                }] })
            }

            const peer = peerTools.find(tool => tool.name === params.name)

            if (peer) {
                const args = params.arguments ?? {}

                if (
                    !object(args)
                    || !validateJsonSchemaValue(peer.schema, args).valid
                )
                    return error(-32602, 'Tool arguments unavailable')

                const outcome = await peer.execute(args)

                return result({
                    content: [{
                        type: 'text',
                        text: JSON.stringify(outcome),
                    }],
                    isError: outcome.status === 'rejected',
                })
            }

            const entry = tools.find(item => item.name === params.name)
            const args = params.arguments ?? {}

            if (
                !turn
                || !entry
                || entry.kind !== 'tool'
                || !('execute' in entry)
                || !object(args)
                || !validateJsonSchemaValue(entry.schema, args).valid
                || (entry.available && !(await entry.available(args)))
            )
                return error(-32602, 'Tool or arguments unavailable')

            const callId = toolCallId(id)
            const key = `MCP_EFFECT#${callId}`
            const assertMutationTargets = async (ids: readonly string[]) => {
                if (!legacy)
                    return

                await assertCurrent()
                const created = new Set(createdAssetIds)
                const unlisted = ids.filter(assetId => !legacy.targetAssetIds.includes(assetId) && !created.has(assetId))

                for (const assetId of new Set(unlisted)) {
                    const receipt = await this.repository.read<{ assetId: string }>(
                        pk,
                        assetKey(assetId),
                    )

                    if (receipt?.assetId === assetId)
                        created.add(assetId)
                }

                assertLegacyMutationTargets(
                    legacy,
                    ids,
                    created,
                )
            }
            const fingerprint = conversationPayloadHash([entry.name, args])
            const wrap = async (
                text:string,
                isError = false,
                attachmentId?: string,
                signal = AbortSignal.timeout(10_000),
            ) => {
                const plain = (
                    text: string,
                    isError: boolean,
                ) =>
                    result({
                        isError,
                        content:[{
                            type:'text',
                            text,
                        }],
                    })

                if (
                    !attachmentId
                    || isError
                )
                    return plain(text, isError)

                try {
                    const manifest = await new AgentToolImages().manifest(
                        imageScope(signal),
                        callId,
                        attachmentId,
                    )

                    return result({
                        isError: false,
                        content: [{
                            type: 'text',
                            text,
                        }],
                        _meta: { lixpiImageAttachment: manifest },
                    })
                } catch {
                    return plain(
                        JSON.stringify(
                            agentToolImageProblem('AGENT_TOOL_IMAGE_UNAVAILABLE'),
                        ),
                        true,
                    )
                }
            }
            const statusKey = `TOOL_EFFECT#${binding.sessionGeneration}#${callId}`
            const trackEffect = entry.intent === 'execute'
            const status = {
                participantId:binding.participantId,
                taskId:intent.taskId ?? `turn-${intent.turnId}`,
                attemptId:identity.attemptId,
                toolName:entry.name,
                state:'outcome-unknown' as const,
                resources:[] as string[],
                updatedAt:Date.now(),
            }
            let observed = Promise.resolve()
            const observeResource = (target:string) => {
                const previous = observed
                observed = (async () => {
                    await previous

                    if (status.resources.includes(target))
                        return

                    if (status.resources.length >= 128)
                        throw new Error('TOO_MANY_RESOURCE_CLAIMS')

                    status.resources.push(target)
                    await this.repository.commit([...await fences(),this.repository.replace(
                        pk,
                        statusKey,
                        {
                            ...status,
                            updatedAt:Date.now(),
                        },
                    )])
                })()

                return observed
            }
            const saved = await this.repository.read<Receipt>(pk, key)

            if (saved) {
                await assertReadTargets(saved.readAssetIds ?? [])

                return saved.fingerprint === fingerprint
                    && saved.output !== undefined
                    ? await wrap(
                        saved.output,
                        saved.isError,
                        saved.imageAttachmentId,
                    )
                    : error(-32001, 'Outcome unknown or request ID already used')
            }

            const workId = intent.taskId ?? `turn-${intent.turnId}`
            const uncertaintyKey = `MCP_UNRESOLVED#${digest([binding.sessionGeneration, workId, fingerprint])}`
            const pending = trackEffect ? [this.repository.put(
                pk,
                statusKey,
                status,
            ), this.repository.put(
                pk,
                uncertaintyKey,
                { callId },
            )] : []
            await this.repository.commit([...await fences(),...pending,this.repository.put(
                pk,
                key,
                {
                    revision:1,
                    fingerprint,
                },
            )])
            const participant = await this.repository.read<ConversationParticipant>(
                pk,
                conversationSessionKeys.participant(binding.participantId),
            )
            const abort = new AbortController()
            let monitor: ReturnType<typeof setTimeout>
            const checkLease = async () => {
                try {
                    await assertCurrent()

                    if (!abort.signal.aborted)
                        monitor = setTimeout(checkLease, AGENT_OWNER_LEASE_MS / 3).unref()
                } catch {
                    abort.abort()
                }
            }
            monitor = setTimeout(checkLease, AGENT_OWNER_LEASE_MS / 3).unref()
            const job = {
                organizationId:binding.organizationId,
                workspaceId:binding.workspaceId,
                conversationAssetId:binding.conversationAssetId,
                userId,
            }

            try {
                const output = await CanvasToolScope.run(
                    {
                        owner:{
                            job,
                            ownerId:callId,
                            participantName: participant?.displayName ?? binding.participantId,
                            abort,
                            fences,
                        },
                        continuationEpoch:identity.ownershipEpoch,
                        compositionIntent: addressedTurn ? trustedCompositionIntent(addressedTurn) : '',
                        reviewComposition: this.reviewComposition
                            && addressedTurn
                            ? async proposal => {
                                await assertCurrent()

                                if (
                                    !proposal.originalIntent
                                    || proposal.originalIntent !== trustedCompositionIntent(addressedTurn)
                                )
                                    return undefined

                                const review = await this.reviewComposition!(proposal)
                                await assertCurrent()

                                return review
                            }
                            : undefined,
                        confirmComposition: async proposal => await approvals.confirmComposition(
                            {
                                ...job,
                                requesterUserId: userId,
                                identity,
                                ...(taskBound
                                    && task
                                    ? { taskId: task.taskId }
                                    : {}),
                            },
                            proposal,
                            abort.signal,
                            assertCurrent,
                        ),
                        allowWorkspaceImageSources: allowsWorkspaceToolImages(turn, !!task || !!privateSource),
                        createdAssetIds,
                        observeResource:trackEffect ? observeResource : undefined,
                        documentEffectFence: (
                            assetId,
                            version,
                            requestId,
                        ) => this.repository.put(
                            pk,
                            `${statusKey}#DOCUMENT#${digest([assetId,version,requestId])}`,
                            {
                                ...status,
                                state:"applied",
                                resources:[`asset:${assetId}@${version}`],
                                updatedAt:Date.now(),
                            },
                        ),
                        turn,
                        assertContextCurrent:assertCurrent,
                        assertReadTargets,
                        assertMutationTargets,
                    },
                    async () => await AgentToolInvocation.run(
                        callId,
                        async () => await entry.execute(
                            args,
                            {
                                ...job,
                                rootCapabilityId:entry.name,
                                runId:identity.attemptId,
                                origin:'model',
                                variant:{
                                    axis:'request',
                                    variantKey:'request',
                                },
                            },
                        ),
                    ),
                )
                const text = JSON.stringify(output) ?? 'null'
                const created = [...createdAssetIds].map(
                    assetId => this.repository.replace(
                        pk,
                        assetKey(assetId),
                        { assetId },
                    ),
                )

                if (Buffer.byteLength(text) > 48_000)
                    return error(-32001, 'Result exceeds transport limit')

                const isError = object(output) && output.status === 'error'
                const attachmentId = !isError
                    && entry.modelOutput === 'image'
                    ? agentToolImageAttachmentId(output)
                    : undefined
                const release: TransactOperation = {
                    type:"delete",
                    tableName:this.repository.tableName,
                    key:{
                        pk,
                        sk:uncertaintyKey,
                    },
                    conditionExpression:"#call = :call",
                    expressionAttributeNames:{"#call":"callId"},
                    expressionAttributeValues:{":call":callId},
                }
                const finished = trackEffect ? [release,this.repository.replace(
                    pk,
                    statusKey,
                    {
                        ...status,
                        state:isError ? "failed" : "applied",
                        updatedAt:Date.now(),
                    },
                )] : []
                await this.repository.commit([...await fences(),...created,...finished,this.repository.put(
                    pk,
                    key,
                    {
                        revision:2,
                        fingerprint,
                        output:text,
                        readAssetIds:[...readAssetIds],
                        isError,
                        ...(attachmentId && { imageAttachmentId: attachmentId }),
                    },
                    1,
                )])

                return await wrap(
                    text,
                    isError,
                    attachmentId,
                    abort.signal,
                )
            } finally {
                clearTimeout(monitor)
                abort.abort()
            }
        } catch {
            return error(-32001, 'Participant unavailable or operation outcome unknown')
        }
    }
}
