import { validateJsonSchemaValue } from '../../../../shared/capability-json-schema.ts'
import {
    assertRevisionPin,
    assertRuntimeId,
    readScope,
    RuntimeError,
    runtimeDigest,
    samePin,
    type RevisionPin,
    type RuntimeOperationContract,
    type RuntimePrincipal,
    type RuntimeProposal,
} from './runtime-contracts.ts'
import {
    type RuntimeAccess,
} from './runtime-access.ts'
import {
    type ExternalOperations,
    type OperationReceipt,
    type RuntimeClock,
    type RuntimeOperationReply,
    type RuntimeReceipts,
    type RuntimeRevisions,
    type RuntimeTargets,
    type WorkloadOperations,
    type WorkloadStore,
} from './runtime-ports.ts'
import {
    assertTargetAccess,
    assertTargetEligible,
} from './workload-validation.ts'

export type RuntimeInvocation = {
    requestId: string
    operationId: string
    target: {
        kind: 'workload'
        runtimeId: string
    } | {
        kind: 'external'
        pin: RevisionPin
        connectionId: string
    }
    input: unknown
    confirmedDigest?: string
}

export type RuntimeOperationGatewayPorts = {
    workloads: WorkloadStore
    revisions: RuntimeRevisions
    targets: RuntimeTargets
    workloadOperations: WorkloadOperations
    externalOperations: ExternalOperations
    receipts: RuntimeReceipts<OperationReceipt>
    clock: RuntimeClock
}

type PlannedOperation = {
    contract: RuntimeOperationContract
    proposal: RuntimeProposal
    revision: RevisionPin
    identity: Record<string, unknown>
    invoke: (
        signal: AbortSignal,
        receiptId: string,
    ) => Promise<RuntimeOperationReply>
}

const receiptOutputLimit = 192 * 1024

const checkedBytes = (
    value: unknown,
    maximum: number,
): number => {
    let serialized: string | undefined

    try {
        serialized = JSON.stringify(value)
    } catch {
        throw new RuntimeError('RUNTIME_INPUT_INVALID', 'The operation value must be JSON serializable.')
    }

    const bytes = typeof serialized === 'string' ? Buffer.byteLength(serialized) : Infinity

    if (bytes > maximum)
        throw new RuntimeError('RUNTIME_INPUT_INVALID', 'The operation value exceeds the permitted size.')

    return bytes
}

export class RuntimeOperationGateway {
    constructor(
        private readonly ports: RuntimeOperationGatewayPorts,
        private readonly access: RuntimeAccess,
    ) {}

    async preview(
        principal: RuntimePrincipal,
        request: RuntimeInvocation,
    ): Promise<{
        proposal: RuntimeProposal
        proposalDigest: string
    }> {
        const { proposal } = await this.plan(principal, request)

        return {
            proposal,
            proposalDigest: runtimeDigest(proposal),
        }
    }

    async invoke(
        principal: RuntimePrincipal,
        request: RuntimeInvocation,
    ): Promise<OperationReceipt> {
        assertRuntimeId(request.requestId, 'The request ID')
        const scope = readScope(principal)
        const plan = await this.plan(principal, request)
        const receiptId = runtimeDigest([scope, principal.principalId, request.requestId])
        const inputDigest = runtimeDigest(request.input)
        const requestDigest = runtimeDigest([plan.identity, plan.revision, request.operationId, inputDigest])
        let receipt = await this.ports.receipts.read(scope, receiptId)

        if (
            receipt
            && receipt.requestDigest !== requestDigest
        )
            throw new RuntimeError('RUNTIME_REQUEST_CONFLICT', 'This request ID names another invocation.')

        if (
            receipt
            && ['succeeded', 'failed', 'withheld'].includes(receipt.state)
        )
            return receipt

        if (
            plan.contract.effect === 'write'
            || request.target.kind === 'external'
        )
            await this.access.requireDecision(plan.proposal, request.confirmedDigest)

        if (!receipt) {
            const result = await this.ports.receipts.create({
                ...scope,
                receiptId,
                requestDigest,
                principalId: principal.principalId,
                operationId: request.operationId,
                inputDigest,
                state: 'prepared',
                updatedAt: this.ports.clock.now(),
                version: 1,
            })
            receipt = result.receipt

            if (receipt.requestDigest !== requestDigest)
                throw new RuntimeError('RUNTIME_REQUEST_CONFLICT', 'This request ID names another invocation.')
        }

        if (
            receipt.state === 'dispatched'
            || receipt.state === 'uncertain'
        ) {
            if (plan.contract.idempotency === 'unsupported')
                return receipt
        } else if (receipt.state !== 'prepared')
            return receipt

        const dispatched = await this.save(receipt, { state: 'dispatched' })
        let reply: RuntimeOperationReply

        try {
            // Reauthorize after approval, then dispatch only an identical plan.
            const current = await this.plan(principal, request)

            if (runtimeDigest(current.proposal) !== runtimeDigest(plan.proposal))
                return await this.save(
                    dispatched,
                    {
                        state: 'withheld',
                        code: 'RUNTIME_STATE_CHANGED',
                    },
                )

            reply = await current.invoke(
                AbortSignal.timeout(plan.contract.timeoutMs),
                receiptId,
            )
        } catch {
            return await this.save(
                dispatched,
                {
                    state: 'uncertain',
                    code: 'RUNTIME_OPERATION_UNAVAILABLE',
                },
            )
        }

        if (reply.outcome === 'rejected')
            return await this.save(
                dispatched,
                {
                    state: 'failed',
                    code: plan.contract.errorCodes.includes(reply.code) ? reply.code : 'RUNTIME_OPERATION_UNAVAILABLE',
                },
            )

        try {
            const outputBytes = checkedBytes(
                reply.output,
                Math.min(plan.contract.maximumOutputBytes, receiptOutputLimit),
            )

            if (!validateJsonSchemaValue(plan.contract.outputSchema, reply.output).valid)
                throw new RuntimeError('RUNTIME_INPUT_INVALID', 'The response does not match the declared output schema.')

            await this.plan(principal, request)

            return await this.save(
                dispatched,
                {
                    state: 'succeeded',
                    output: reply.output,
                    outputBytes,
                    outputDigest: runtimeDigest(reply.output),
                },
            )
        } catch {
            return await this.save(
                dispatched,
                {
                    state: 'withheld',
                    code: 'RUNTIME_OPERATION_UNAVAILABLE',
                },
            )
        }
    }

    private async plan(
        principal: RuntimePrincipal,
        request: RuntimeInvocation,
    ): Promise<PlannedOperation> {
        const scope = readScope(principal)
        assertRuntimeId(request.operationId, 'The operation ID')
        let revision: RevisionPin
        let identity: Record<string, unknown>
        let contract: RuntimeOperationContract | undefined
        let invoke: PlannedOperation['invoke']

        if (request.target.kind === 'workload') {
            assertRuntimeId(request.target.runtimeId, 'The runtime ID')
            const workload = await this.ports.workloads.read(scope, request.target.runtimeId)

            if (
                !workload
                || workload.tenantId !== scope.tenantId
                || workload.workspaceId !== scope.workspaceId
            )
                throw new RuntimeError('RUNTIME_NOT_FOUND', 'The workload is unavailable.')

            await this.access.authorize(
                principal,
                'workload.read',
                { runtimeId: workload.runtimeId },
            )
            const definition = await this.ports.revisions.read({
                principal,
                pin: workload.pin,
            })
            const descriptor = definition?.workloads.find(value => value.workloadId === workload.descriptor.workloadId)

            if (
                !definition
                || !samePin(definition.pin, workload.pin)
                || runtimeDigest(descriptor) !== workload.descriptorDigest
            )
                throw new RuntimeError('RUNTIME_OPERATION_UNAVAILABLE', 'The pinned workload contract is unavailable.')

            if (
                workload.desired !== 'running'
                || !workload.reachable
                || !['running', 'ready'].includes(workload.phase)
            )
                throw new RuntimeError('RUNTIME_OPERATION_UNAVAILABLE', 'The workload is not available.')

            const target = await this.ports.targets.read(scope, workload.target.targetId)

            if (
                !target
                || target.identity.generation !== workload.target.identityGeneration
            )
                throw new RuntimeError('RUNTIME_TARGET_UNAVAILABLE', 'The target identity has changed.')

            assertTargetAccess(
                target,
                scope,
                this.ports.clock.now(),
            )
            assertTargetEligible(target, workload.descriptor)
            revision = workload.pin
            identity = {
                runtimeId: workload.runtimeId,
                epoch: workload.epoch,
                targetId: target.targetId,
                identityGeneration: target.identity.generation,
            }
            contract = workload.descriptor.operations.find(value => value.operationId === request.operationId)
            invoke = (signal, receiptId) =>
                this.ports.workloadOperations.invoke({
                    ...scope,
                    runtimeId: workload.runtimeId,
                    epoch: workload.epoch,
                    targetId: target.targetId,
                    identityGeneration: target.identity.generation,
                    operationId: request.operationId,
                    idempotencyKey: receiptId,
                    input: request.input,
                    signal,
                })
        } else {
            assertRevisionPin(request.target.pin)
            assertRuntimeId(request.target.connectionId, 'The connection ID')
            const definition = await this.ports.revisions.read({
                principal,
                pin: request.target.pin,
            })
            const external = definition?.externalOperations.find(value => value.operationId === request.operationId)

            if (
                !definition
                || !samePin(definition.pin, request.target.pin)
                || !external
            )
                throw new RuntimeError('RUNTIME_OPERATION_UNAVAILABLE', 'The pinned operation contract is unavailable.')

            const connection = await this.ports.externalOperations.readConnection(scope, request.target.connectionId)

            if (
                !connection
                || connection.tenantId !== scope.tenantId
                || !connection.workspaceIds.includes(scope.workspaceId)
                || !connection.allowedOrigins.includes(external.endpoint.origin)
            )
                throw new RuntimeError('RUNTIME_ACCESS_DENIED', 'The external connection is not authorized for this operation.')

            revision = definition.pin
            identity = {
                connectionId: connection.connectionId,
                endpoint: external.endpoint,
                externalCharges: external.externalCharges,
            }
            contract = external
            invoke = (signal, receiptId) =>
                this.ports.externalOperations.invoke({
                    connectionId: connection.connectionId,
                    endpoint: external.endpoint,
                    ...(external.idempotency === 'supported' && { idempotencyKey: receiptId }),
                    input: request.input,
                    signal,
                })
        }

        if (!contract)
            throw new RuntimeError('RUNTIME_OPERATION_UNAVAILABLE', 'The operation is unavailable.')

        checkedBytes(request.input, contract.maximumInputBytes)

        if (!validateJsonSchemaValue(contract.inputSchema, request.input).valid)
            throw new RuntimeError('RUNTIME_INPUT_INVALID', 'The operation input does not match its declared schema.')

        const subject = {
            ...identity,
            pin: revision,
            operationId: request.operationId,
            inputDigest: runtimeDigest(request.input),
            permissions: contract.permissions,
        }
        await this.access.authorize(
            principal,
            'operation.invoke',
            subject,
        )

        for (const permission of contract.permissions)
            await this.access.authorize(
                principal,
                'operation.invoke',
                {
                    ...subject,
                    permission,
                },
            )

        return {
            contract,
            revision,
            identity,
            proposal: {
                action: 'operation.invoke',
                principal,
                subject,
            },
            invoke,
        }
    }

    private async save(
        receipt: OperationReceipt,
        patch: Partial<OperationReceipt>,
    ): Promise<OperationReceipt> {
        const next = {
            ...receipt,
            ...patch,
            version: receipt.version + 1,
            updatedAt: this.ports.clock.now(),
        }

        if (!(await this.ports.receipts.replace(next, receipt.version)))
            throw new RuntimeError('RUNTIME_STATE_CHANGED', 'The operation receipt changed concurrently.')

        return next
    }
}
