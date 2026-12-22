import {
    assertRuntimeId,
    readScope,
    RuntimeError,
    runtimeDigest,
    type RuntimePrincipal,
    type RuntimeProposal,
    type RuntimeResourceRef,
} from './runtime-contracts.ts'
import {
    type RuntimeAccess,
} from './runtime-access.ts'
import {
    type DataMover,
    type DataSources,
    type ExternalOperations,
    type RuntimeClock,
    type RuntimeReceipts,
    type RuntimeTargets,
    type TransferDestination,
    type TransferReceipt,
    type TransferSubset,
} from './runtime-ports.ts'
import { assertTargetAccess } from './workload-validation.ts'

export type RuntimeTransferRequest = {
    requestId: string
    source: RuntimeResourceRef
    subset: TransferSubset
    destination: TransferDestination
    purpose: string
    confirmedDigest?: string
}

export type RuntimeTransferControllerPorts = {
    sources: DataSources
    mover: DataMover
    targets: RuntimeTargets
    externalOperations: ExternalOperations
    receipts: RuntimeReceipts<TransferReceipt>
    clock: RuntimeClock
}

export class RuntimeTransferController {
    constructor(
        private readonly ports: RuntimeTransferControllerPorts,
        private readonly access: RuntimeAccess,
    ) {}

    async preview(
        principal: RuntimePrincipal,
        request: RuntimeTransferRequest,
    ) {
        const plan = await this.plan(principal, request)

        return {
            proposal: plan.proposal,
            proposalDigest: runtimeDigest(plan.proposal),
            bytes: plan.bytes,
            digest: plan.digest,
        }
    }

    async transfer(
        principal: RuntimePrincipal,
        request: RuntimeTransferRequest,
    ): Promise<TransferReceipt> {
        assertRuntimeId(request.requestId, 'The transfer request ID')
        const scope = readScope(principal)
        const plan = await this.plan(principal, request)
        const requestDigest = runtimeDigest(plan.proposal)
        const receiptId = runtimeDigest([scope, principal.principalId, request.requestId])
        let receipt = await this.ports.receipts.read(scope, receiptId)

        if (
            receipt
            && receipt.requestDigest !== requestDigest
        )
            throw new RuntimeError('RUNTIME_REQUEST_CONFLICT', 'The request ID names another transfer.')

        if (
            receipt
            && ['completed', 'failed', 'revoked'].includes(receipt.state)
        )
            return receipt

        await this.access.requireDecision(plan.proposal, request.confirmedDigest)

        if (!receipt) {
            receipt = (
                await this.ports.receipts.create({
                    ...scope,
                    receiptId,
                    requestDigest,
                    requestedBy: principal,
                    source: request.source,
                    subset: request.subset,
                    destination: request.destination,
                    purpose: request.purpose,
                    bytes: plan.bytes,
                    digest: plan.digest,
                    state: 'authorized',
                    accessExpiresAt: plan.expiresAt,
                    updatedAt: this.ports.clock.now(),
                    version: 1,
                })
            ).receipt

            if (receipt.requestDigest !== requestDigest)
                throw new RuntimeError('RUNTIME_REQUEST_CONFLICT', 'The request ID names another transfer.')
        }

        if (['completed', 'failed', 'revoked'].includes(receipt.state))
            return receipt

        let current: Awaited<ReturnType<RuntimeTransferController['plan']>>

        try {
            current = await this.plan(principal, request)

            if (
                runtimeDigest(current.proposal) !== requestDigest
                || receipt.accessExpiresAt <= this.ports.clock.now()
            )
                throw new RuntimeError('RUNTIME_ACCESS_DENIED', 'The transfer authorization has changed.')
        } catch {
            await this.ports.mover.revoke(receiptId)

            return await this.save(
                receipt,
                'revoked',
                'RUNTIME_ACCESS_DENIED',
            )
        }

        const moving = await this.save(receipt, 'moving')
        const observation = await this.ports.mover.observe(receiptId)
        const result = observation.state === 'completed' ? observation : await this.ports.mover.move({
            transferId: receiptId,
            scope,
            purpose: receipt.purpose,
            destinationIdentity: current.destinationIdentity,
            source: receipt.source,
            subset: receipt.subset,
            destination: receipt.destination,
            maximumBytes: receipt.bytes,
            digest: receipt.digest,
            accessExpiresAt: Math.min(receipt.accessExpiresAt, current.expiresAt),
        })

        if (
            result.bytes !== receipt.bytes
            || result.digest !== receipt.digest
        ) {
            await this.ports.mover.revoke(receiptId)

            return await this.save(
                moving,
                'failed',
                'RUNTIME_ARTIFACT_MISMATCH',
            )
        }

        try {
            const refreshed = await this.plan(principal, request)

            if (
                runtimeDigest(refreshed.proposal) !== requestDigest
                || receipt.accessExpiresAt <= this.ports.clock.now()
            )
                throw new RuntimeError('RUNTIME_ACCESS_DENIED', 'The transfer authorization has changed.')
        } catch {
            await this.ports.mover.revoke(receiptId)

            return await this.save(
                moving,
                'revoked',
                'RUNTIME_ACCESS_DENIED',
            )
        }

        return await this.save(moving, 'completed')
    }

    private async plan(
        principal: RuntimePrincipal,
        request: RuntimeTransferRequest,
    ) {
        const scope = readScope(principal)
        assertRuntimeId(request.source.resourceId, 'The source resource')
        assertRuntimeId(request.source.revision, 'The source revision')

        if (
            !request.purpose?.trim()
            || request.purpose.length > 2048
        )
            throw new RuntimeError('RUNTIME_INPUT_INVALID', 'A transfer purpose is required.')

        if (request.subset.kind === 'paths') {
            if (
                !request.subset.paths.length
                || request.subset.paths.length > 256
                || request.subset.paths.some(
                    path => !path || path.startsWith('/') || path.includes('\\') || path.split('/').some(
                        segment => !segment || segment === '.' || segment === '..',
                    ),
                )
                || new Set(request.subset.paths).size !== request.subset.paths.length
            )
                throw new RuntimeError('RUNTIME_INPUT_INVALID', 'The selected relative paths are invalid.')
        } else if (request.subset.kind !== 'whole')
            throw new RuntimeError('RUNTIME_INPUT_INVALID', 'The transfer subset is invalid.')

        const source = await this.ports.sources.describe({
            scope,
            source: request.source,
            subset: request.subset,
        })

        if (
            !source
            || source.tenantId !== scope.tenantId
            || source.workspaceId !== scope.workspaceId
        )
            throw new RuntimeError('RUNTIME_NOT_FOUND', 'The source is unavailable.')

        if (
            !Number.isSafeInteger(source.bytes)
            || source.bytes < 0
            || !/^(sha256:)?[a-f0-9]{64}$/.test(source.digest)
        )
            throw new RuntimeError('RUNTIME_INPUT_INVALID', 'The source has no verified transfer identity.')

        let destinationIdentity: Record<string, unknown> = {
            kind: 'workspace',
            workspaceId: scope.workspaceId,
        }

        if (request.destination.kind === 'target') {
            assertRuntimeId(request.destination.targetId, 'The target ID')
            const target = assertTargetAccess(
                await this.ports.targets.read(scope, request.destination.targetId),
                scope,
                this.ports.clock.now(),
            )

            if (
                !target.connected
                || !target.isolation.evidenceId
                || !target.isolation.dedicatedToWorkload
                || !target.isolation.defaultDenyNetwork
                || !target.isolation.freshWritableState
                || !['vm', 'microvm'].includes(target.isolation.boundary)
            )
                throw new RuntimeError('RUNTIME_TARGET_ISOLATION_UNVERIFIED', 'The destination target is not isolated.')

            destinationIdentity = {
                targetId: target.targetId,
                generation: target.identity.generation,
                evidenceId: target.isolation.evidenceId,
            }
        } else if (request.destination.kind === 'external') {
            const connection = await this.ports.externalOperations.readConnection(scope, request.destination.connectionId)

            if (
                !connection
                || connection.tenantId !== scope.tenantId
                || !connection.workspaceIds.includes(scope.workspaceId)
            )
                throw new RuntimeError('RUNTIME_ACCESS_DENIED', 'The destination connection is not authorized.')

            destinationIdentity = {
                connectionId: connection.connectionId,
                allowedOrigins: connection.allowedOrigins,
            }
        } else if (request.destination.kind !== 'workspace')
            throw new RuntimeError('RUNTIME_INPUT_INVALID', 'The transfer destination is invalid.')

        const subject = {
            source: request.source,
            subset: request.subset,
            destination: request.destination,
            destinationIdentity,
            purpose: request.purpose,
            bytes: source.bytes,
            digest: source.digest,
        }
        const exporter = await this.access.authorize(
            principal,
            'data.export',
            subject,
        )
        const importer = await this.access.authorize(
            principal,
            'data.import',
            subject,
        )
        const proposal: RuntimeProposal = {
            action: 'data.export',
            principal,
            subject,
        }

        return {
            proposal,
            destinationIdentity,
            bytes: source.bytes,
            digest: source.digest,
            expiresAt: Math.min(exporter.expiresAt, importer.expiresAt),
        }
    }

    private async save(
        receipt: TransferReceipt,
        state: TransferReceipt['state'],
        code?: string,
    ): Promise<TransferReceipt> {
        const next = {
            ...receipt,
            state,
            ...(code && { code }),
            updatedAt: this.ports.clock.now(),
            version: receipt.version + 1,
        }

        if (!(await this.ports.receipts.replace(next, receipt.version)))
            throw new RuntimeError('RUNTIME_STATE_CHANGED', 'The transfer receipt changed concurrently.')

        return next
    }
}
