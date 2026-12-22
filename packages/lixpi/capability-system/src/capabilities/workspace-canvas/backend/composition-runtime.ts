import {
    type CanvasState,
} from '@lixpi/constants'
import { compareCompositionRevisions } from '@lixpi/svg-shapes-library/composition-compatibility'
import { compositionConnections } from './canvas-agent-operations.ts'
import {
    type CompositionManifest,
} from '@lixpi/svg-shapes-library/compositions'
import {
    type CapabilityActionAuthorizationContext,
} from '../../../backend/capability-action-registry.ts'
import {
    type CapabilityAgentRegistration,
} from '../../../backend/capability-agent-registry.ts'
import { WORKSPACE_CANVAS_OPERATION } from './canvas-agent-tools.ts'
import {
    CompositionGate,
    type CompositionPolicyPort,
} from './composition-policy.ts'
import { RuntimeAccess } from './runtime/runtime-access.ts'
import {
    RuntimeOperationGateway,
    type RuntimeInvocation,
} from './runtime/operation-gateway.ts'
import {
    RuntimeTransferController,
    type RuntimeTransferRequest,
} from './runtime/transfer-controller.ts'
import {
    RuntimeMetering,
    PaidComputePolicy,
    type PaidComputeSettings,
} from './runtime/paid-compute.ts'
import {
    WorkloadController,
    type WorkloadControllerPorts,
    type WorkloadDataDestructionRequest,
    type WorkloadLaunchRequest,
    type WorkloadRolloutRequest,
    type WorkloadStartRequest,
} from './runtime/workload-controller.ts'
import {
    type DataMover,
    type DataSources,
    type ExternalOperations,
    type OperationReceipt,
    type PaidComputeNotices,
    type PayerAccounts,
    type RuntimeAuthorization,
    type RuntimeReceipts,
    type TransferReceipt,
    type UsageJournal,
    type WorkloadOperations,
} from './runtime/runtime-ports.ts'
import {
    RuntimeError,
    runtimeDigest,
    type RuntimePrincipal,
    type RuntimeRevision,
    type RuntimeTarget,
    type WorkloadRecord,
} from './runtime/runtime-contracts.ts'
import {
    selectWorkload,
    selectExternalOperation,
} from './runtime/workload-validation.ts'

export type CompositionRuntimePorts = Omit<WorkloadControllerPorts, 'revisions' | 'compatibility'> & {
    canvas: () => Promise<{
        state: CanvasState
        revision: number
    }>
    principal: RuntimePrincipal
    policy: CompositionPolicyPort
    settings: PaidComputeSettings
    journal: UsageJournal
    accounts: PayerAccounts
    authorization: RuntimeAuthorization
    notices: PaidComputeNotices
    operations: RuntimeReceipts<OperationReceipt>
    transfers: RuntimeReceipts<TransferReceipt>
    workloadOperations: WorkloadOperations
    externalOperations: ExternalOperations
    mover: DataMover
    sources: DataSources
    listTargets: () => Promise<RuntimeTarget[]>
    listWorkloads: () => AsyncIterable<WorkloadRecord>
    destroy: (
        runtimeId: string,
        version: number,
    ) => Promise<boolean>
    revision: (pin: RuntimeRevision['pin']) => Promise<{
        manifest: CompositionManifest
        descriptor: Uint8Array
    }>
}

export type CompositionRuntimeAccess = (context: CapabilityActionAuthorizationContext) => Promise<CompositionRuntimePorts>
export type CompositionRuntimeFactory = typeof createRuntime

// runtime.json is itself a digest-pinned artifact. It cannot add a second,
// undisclosed image, execution path, workload or operation to the manifest.
export const runtimeRevision = (
    manifest: CompositionManifest,
    descriptor: Uint8Array,
): RuntimeRevision => {
    const parsed = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(descriptor),
    )

    if (
        parsed?.schemaVersion !== 1
        || !Array.isArray(parsed.workloads)
        || !Array.isArray(parsed.externalOperations)
        || parsed.workloads.length !== (manifest.workloads?.length ?? 0)
    )
        throw new Error('INVALID_RUNTIME_DESCRIPTOR')

    const revision: RuntimeRevision = {
        pin: manifest.pin,
        workloads: parsed.workloads,
        externalOperations: parsed.externalOperations,
    }
    const operations = new Map(manifest.operations?.map(item => [item.id, item.permissions]))
    const checkOperation = (
        operationId: string,
        permissions: string[],
    ) => {
        const declared = operations.get(operationId)

        if (
            !declared
            || runtimeDigest(
                declared.toSorted(),
            ) !== runtimeDigest(
                permissions.toSorted(),
            )
        )
            throw new Error('RUNTIME_OPERATION_MISMATCH')
    }

    for (const workload of manifest.workloads ?? []) {
        const resolved = selectWorkload(
            revision,
            manifest.pin,
            workload.id,
        )
        const { artifact } = resolved
        const { source } = workload
        const matches = source.kind === 'image'
            ? artifact.kind === 'image' && source.digest === artifact.digest && source.repository === artifact.repository
            : artifact.kind === 'source' && source.url === artifact.repository && source.commit === artifact.commit && source.buildFile === artifact.recipePath

        if (
            !matches
            || resolved.lifecycle !== workload.lifecycle
            || runtimeDigest(
                resolved.architectures.toSorted(),
            ) !== runtimeDigest(
                workload.architectures.toSorted(),
            )
            || runtimeDigest(
                resolved.operations.map(operation => operation.operationId).sort(),
            ) !== runtimeDigest(
                workload.operations.toSorted(),
            )
        )
            throw new Error('RUNTIME_WORKLOAD_MISMATCH')

        for (const operation of resolved.operations)
            checkOperation(operation.operationId, operation.permissions)
    }

    for (const operation of revision.externalOperations) {
        selectExternalOperation(
            revision,
            manifest.pin,
            operation.operationId,
        )
        checkOperation(operation.operationId, operation.permissions)
    }

    return revision
}

const publicWorkload = (record: WorkloadRecord) => ({
    runtimeId: record.runtimeId,
    pin: record.pin,
    version: record.version,
    targetId: record.target.targetId,
    lifecycle: record.descriptor.lifecycle,
    phase: record.phase,
    waitingFor: record.waitingFor,
    reachable: record.reachable,
    lastObservedAt: record.lastObservedAt,
    outputs: record.outputs,
    retainedMountIds: record.retainedMountIds,
    spendingLimitMicros: record.payment?.spendingLimitMicros,
    currency: record.payment?.currency,
})

const commands = {
    list_composition_workloads: ['inspect', 'Find authorized running and stopped instances and their immutable pins.'],
    destroy_composition_workload: ['execute', 'Remove one explicitly named, stopped instance at expectedVersion. Always waits for human approval and never deletes retained volumes.'],
    destroy_composition_volumes: ['execute', 'Permanently delete only the named retained mountIds on a stopped runtimeId at expectedVersion. Requires separate human approval. Never use this to resolve a pruning conflict without explicit instructions.'],
    list_composition_targets: ['inspect', 'List enrolled compute and GPU targets without allocating them.'],
    preview_composition_launch: ['inspect', 'Review the proposed job or service, cost and target. Supply pin, workloadId, targetId and spendingLimitMicros for paid compute.'],
    launch_composition: ['execute', 'Launch one job or persistent service from an exact pin and workloadId. Use the reviewed targetId and spending limit.'],
    read_composition_workload: ['inspect', 'Read a runtimeId, its pin, status, outputs and accrued charges.'],
    stop_composition_workload: ['execute', 'Stop the named runtimeId while retaining its persistent data and pin.'],
    start_composition_workload: ['execute', 'Resume the named stopped runtimeId with its current pin and a spending limit when paid.'],
    upgrade_composition_workload: ['execute', 'Upgrade a stopped service only on explicit user instruction. Supply runtimeId, expectedVersion and pin.'],
    preview_composition_operation: ['inspect', 'Inspect the effects of a declared operationId on a target with input.'],
    invoke_composition_operation: ['execute', 'Call an authorized operationId with input on a workload runtimeId or external connectionId and pin.'],
    preview_composition_transfer: ['inspect', 'Review source, subset, destination and purpose without moving any data.'],
    transfer_composition_data: ['execute', 'Transfer only the authorized source and subset to the reviewed destination for the declared purpose.'],
} as const

type Command = keyof typeof commands

export const checkBoundViews = async (
    ports: Pick<CompositionRuntimePorts, 'canvas' | 'revision'>,
    request: Parameters<WorkloadControllerPorts['compatibility']['check']>[0],
) => {
    const {
        state,
        revision,
    } = await ports.canvas()
    const { manifest: candidate } = await ports.revision(request.to)
    const affectedNodeIds: string[] = []
    const issues: string[] = []

    for (const node of state.nodes) {
        if (
            node.type !== 'composition'
            || node.composition.deploymentId !== request.runtimeId
        )
            continue

        affectedNodeIds.push(node.nodeId)
        const { manifest: current } = await ports.revision(node.composition.pin)
        const report = compareCompositionRevisions({
            current,
            candidate,
            configuration: node.composition.configuration,
            connections: compositionConnections(state, node.nodeId),
        })

        if (report.status !== 'compatible')
            issues.push(node.nodeId)
    }

    return {
        state: issues.length
            || request.from.entryId !== request.to.entryId
            ? 'incompatible' as const
            : 'compatible' as const,
        affectedNodeIds,
        canvasRevision: revision,
        evidenceDigest: runtimeDigest([request, revision, affectedNodeIds, issues, candidate]),
    }
}

export const createRuntime = (ports: CompositionRuntimePorts) => {
    const {
        principal,
        clock,
        policy,
        targets,
        externalOperations,
    } = ports
    const access = new RuntimeAccess(
        ports.authorization,
        {
            decide: async ({
                proposal,
                proposalDigest,
            }) => {
                const { subject } = proposal
                const pin = subject.pin as RuntimeRevision['pin'] | undefined
                const gate = new CompositionGate(policy)

                return await gate.execute(
                    async () => ({
                        action: proposal.action === 'workload.destroy-data'
                            ? 'destroy'
                            : proposal.action === 'operation.invoke'
                                ? 'invoke'
                                : proposal.action.startsWith('data.')
                                    ? 'transfer'
                                    : proposal.action === 'workload.rollout'
                                        ? 'upgrade'
                                        : 'deploy',
                        entryId: pin?.entryId ?? String(subject.runtimeId ?? proposal.action),
                        revisions: pin ? [pin.revision] : [],
                        details: {
                            proposal,
                            proposalDigest,
                        },
                    }),
                    async () => ({
                        state: 'approved' as const,
                        proposalDigest,
                        expiresAt: clock.now() + 1000,
                    }),
                )
            },
        },
        clock,
    )
    const revisions = {
        read: async ({ pin }: { pin: RuntimeRevision['pin'] }) => {
            const {
                manifest,
                descriptor,
            } = await ports.revision(pin)

            return runtimeRevision(manifest, descriptor)
        },
    }
    const metering = new RuntimeMetering(ports.journal, ports.billing)
    const payment = new PaidComputePolicy(
        ports.accounts,
        ports.store,
        ports.notices,
        ports.billing,
        metering,
        clock,
        ports.settings,
    )
    const workloads = new WorkloadController(
        {
            ...ports,
            revisions,
            compatibility: { check: request => checkBoundViews(ports, request) },
        },
        access,
        metering,
        payment,
    )
    const operations = new RuntimeOperationGateway(
        {
            workloads: ports.store,
            revisions,
            targets,
            workloadOperations: ports.workloadOperations,
            externalOperations,
            receipts: ports.operations,
            clock,
        },
        access,
    )
    const transfers = new RuntimeTransferController(
        {
            sources: ports.sources,
            mover: ports.mover,
            targets,
            externalOperations,
            receipts: ports.transfers,
            clock,
        },
        access,
    )
    const execute = async (
        name: string,
        input: Record<string, unknown>,
    ) => {
        if (!Object.hasOwn(commands, name))
            throw new Error('INVALID_COMPOSITION_RUNTIME_COMMAND')

        const request = {
            ...input,
            requestId: policy.attempt,
        }
        const runtimeId = String(input.runtimeId ?? '')

        switch (name) {
            case 'list_composition_workloads': {
                const records = []

                for await (const record of ports.listWorkloads()) {
                    if (
                        record.tenantId !== principal.tenantId
                        || record.workspaceId !== principal.workspaceId
                    )
                        continue

                    if (await access.findGrant(
                        principal,
                        'workload.read',
                        { runtimeId: record.runtimeId },
                    ))
                        records.push(
                            publicWorkload(record),
                        )
                }

                return records
            }
            case 'destroy_composition_volumes':
                return publicWorkload(await workloads.destroyData(principal, input as WorkloadDataDestructionRequest))
            case 'destroy_composition_workload': {
                const { workload } = await workloads.read(principal, runtimeId)

                if (
                    workload.version !== input.expectedVersion
                    || !workload.resourcesReleased
                    || workload.retainedMountIds.length
                )
                    throw new Error('COMPOSITION_DESTROY_BLOCKED')

                const subject = {
                    runtimeId,
                    version: workload.version,
                    pin: workload.pin,
                    destroyInstance: true,
                }
                await access.authorize(
                    principal,
                    'workload.destroy-data',
                    subject,
                )
                await access.requireDecision(
                    {
                        action: 'workload.destroy-data',
                        principal,
                        subject,
                    },
                    input.confirmedDigest as string | undefined,
                )
                await access.authorize(
                    principal,
                    'workload.destroy-data',
                    subject,
                )

                return { destroyed: await ports.destroy(runtimeId, workload.version) }
            }
            case 'list_composition_targets':
                return (await ports.listTargets()).map(
                    target => ({
                        targetId: target.targetId,
                        kind: target.kind,
                        connected: target.connected,
                        architectures: target.architectures,
                        limits: target.limits,
                        gpus: target.gpus,
                    }),
                )
            case 'preview_composition_launch':
                return await workloads.previewLaunch(principal, request as WorkloadLaunchRequest)
            case 'launch_composition':
                return publicWorkload(await workloads.launch(principal, request as WorkloadLaunchRequest))
            case 'read_composition_workload': {
                const {
                    workload,
                    accrued,
                } = await workloads.read(principal, runtimeId)

                return {
                    ...publicWorkload(workload),
                    accrued,
                }
            }
            case 'stop_composition_workload':
                return publicWorkload(await workloads.stop(principal, runtimeId))
            case 'start_composition_workload':
                return publicWorkload(await workloads.start(principal, input as WorkloadStartRequest))
            case 'upgrade_composition_workload':
                return publicWorkload(
                    await workloads.rollout(
                        principal,
                        {
                            ...input as WorkloadRolloutRequest,
                            instructionId: runtimeDigest([policy.attempt, policy.originalIntent]),
                        },
                    ),
                )
            case 'preview_composition_operation':
                return await operations.preview(principal, request as RuntimeInvocation)
            case 'invoke_composition_operation':
                return await operations.invoke(principal, request as RuntimeInvocation)
            case 'preview_composition_transfer':
                return await transfers.preview(principal, request as RuntimeTransferRequest)
            case 'transfer_composition_data':
                return await transfers.transfer(principal, request as RuntimeTransferRequest)
        }
    }

    return {
        workloads,
        execute: async (name: string, input: Record<string, unknown>) => {
            try {
                return await execute(name, input)
            } catch (error) {
                if (
                    principal.kind === 'user'
                    && input.confirmedDigest === undefined
                    && error instanceof RuntimeError
                    && error.code === 'RUNTIME_CONFIRMATION_REQUIRED'
                )
                    return {
                        confirmationRequired: true,
                        proposal: error.details.proposal,
                        proposalDigest: error.details.proposalDigest,
                    }

                throw error
            }
        },
    }
}

const id = {
    type: 'string',
    minLength: 1,
    maxLength: 256,
}
const positive = {
    type: 'integer',
    minimum: 1,
}
const object = { type: 'object' }
const pin = {
    ...object,
    properties: {
        entryId: id,
        revision: positive,
    },
    required: ['entryId', 'revision'],
    additionalProperties: false,
}
const schema = (name: Command) => {
    if (name === 'destroy_composition_volumes')
        return {
            ...object,
            properties: {
                runtimeId: id,
                expectedVersion: positive,
                mountIds: {
                    type: 'array',
                    items: id,
                    minItems: 1,
                    uniqueItems: true,
                },
            },
            required: ['runtimeId', 'expectedVersion', 'mountIds'],
            additionalProperties: false,
        }

    if (name === 'destroy_composition_workload')
        return {
            ...object,
            properties: {
                runtimeId: id,
                expectedVersion: positive,
            },
            required: ['runtimeId', 'expectedVersion'],
            additionalProperties: false,
        }

    const fields = name.endsWith('operation')
        ? {
            operationId: id,
            input: {},
            target: object,
        }
        : name.endsWith('transfer')
            || name === 'transfer_composition_data'
            ? {
                source: object,
                subset: object,
                destination: object,
                purpose: id,
            }
            : name === 'list_composition_targets'
                || name === 'list_composition_workloads'
                ? {}
                : name === 'launch_composition'
                    || name.endsWith('launch')
                    ? {
                        workloadId: id,
                        targetId: id,
                        pin,
                        spendingLimitMicros: positive,
                    }
                    : name === 'upgrade_composition_workload'
                        ? {
                            runtimeId: id,
                            expectedVersion: positive,
                            pin,
                        }
                        : name === 'start_composition_workload'
                            ? {
                                runtimeId: id,
                                spendingLimitMicros: positive,
                            }
                            : { runtimeId: id }

    return {
        ...object,
        properties: fields,
        required: Object.keys(fields).filter(key => key !== 'spendingLimitMicros'),
        additionalProperties: false,
    }
}

export const createRuntimeTools = (access: CompositionRuntimeAccess): CapabilityAgentRegistration[] =>
    Object.entries(commands).map(([key, [intent, description]]) => {
        const name = key as Command

        return {
            kind: 'tool',
            name,
            description,
            intent,
            externalSession: true,
            operationFamilies: intent === 'execute' ? [WORKSPACE_CANVAS_OPERATION] : [],
            schema: schema(name),
            execute: async (input, context) => {
                const runtime = createRuntime(await access(context))

                return {
                    status: 'completed',
                    data: await runtime.execute(name, input),
                }
            },
        }
    })
