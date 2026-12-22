import {
    assertRevisionPin,
    assertRuntimeId,
    isTerminalPhase,
    readScope,
    RuntimeError,
    runtimeDigest,
    samePin,
    type RevisionPin,
    type RuntimePayer,
    type RuntimePrincipal,
    type RuntimeProposal,
    type RuntimeQuote,
    type RuntimeScope,
    type RuntimeTarget,
    type WorkloadDescriptor,
    type WorkloadPayment,
    type WorkloadPhase,
    type WorkloadRecord,
    type WorkloadWaitReason,
} from './runtime-contracts.ts'
import {
    type RuntimeAccess,
} from './runtime-access.ts'
import {
    computeStreamId,
    storageStreamId,
    type PaidComputePolicy,
    type PaidComputeState,
    type RuntimeMetering,
} from './paid-compute.ts'
import {
    type RuntimeBilling,
    type RuntimeClock,
    type RuntimeCompatibility,
    type RuntimeRevisions,
    type RuntimeTargets,
    type WorkloadArtifacts,
    type WorkloadCredentials,
    type WorkloadDispatcher,
    type WorkloadDispatchers,
    type WorkloadObservation,
    type WorkloadRunRef,
    type WorkloadStore,
} from './runtime-ports.ts'
import {
    assertResolvedImage,
    assertTargetAccess,
    assertTargetEligible,
    selectWorkload,
} from './workload-validation.ts'

const WRITE_ATTEMPTS = 5

export type WorkloadControllerPorts = {
    store: WorkloadStore
    revisions: RuntimeRevisions
    compatibility: RuntimeCompatibility
    artifacts: WorkloadArtifacts
    targets: RuntimeTargets
    credentials: WorkloadCredentials
    dispatchers: WorkloadDispatchers
    billing: RuntimeBilling
    clock: RuntimeClock
}

export type WorkloadLaunchRequest = {
    requestId: string
    pin: RevisionPin
    workloadId: string
    // Always named by the caller. An unavailable target is reported and is
    // never replaced by another one.
    targetId: string
    spendingLimitMicros?: number
    confirmedDigest?: string
}

export type WorkloadStartRequest = {
    runtimeId: string
    spendingLimitMicros?: number
    confirmedDigest?: string
}

export type WorkloadRolloutRequest = {
    runtimeId: string
    pin: RevisionPin
    expectedVersion: number
    // Identifies the user's own upgrade instruction. Authorization checks
    // that it names this instance.
    instructionId?: string
    confirmedDigest?: string
}

export type WorkloadDataDestructionRequest = {
    runtimeId: string
    expectedVersion: number
    mountIds: string[]
    confirmedDigest?: string
}

type LaunchPlan = {
    descriptor: WorkloadDescriptor
    target: RuntimeTarget
    payment?: WorkloadPayment
    proposal: RuntimeProposal
}

// Owns the desired state of every job and service. Each external step has a
// stable ID and is recorded before or after it runs, so calling reconcile
// again after a crash or a lost response continues the same run.
export class WorkloadController {
    constructor(
        private readonly ports: WorkloadControllerPorts,
        private readonly access: RuntimeAccess,
        private readonly metering: RuntimeMetering,
        private readonly policy: PaidComputePolicy,
    ) {}

    // Returns the exact proposal that launch will ask to confirm.
    async previewLaunch(
        principal: RuntimePrincipal,
        request: WorkloadLaunchRequest,
    ): Promise<RuntimeProposal> {
        const plan = await this.planLaunch(principal, request)

        return plan.proposal
    }

    async launch(
        principal: RuntimePrincipal,
        request: WorkloadLaunchRequest,
    ): Promise<WorkloadRecord> {
        assertRuntimeId(request.requestId, 'The request ID')
        const scope = readScope(principal)
        const runtimeId = this.createRuntimeId(scope, request.requestId)
        const requestDigest = runtimeDigest({
            principalId: principal.principalId,
            pin: request.pin,
            workloadId: request.workloadId,
            targetId: request.targetId,
            spendingLimitMicros: request.spendingLimitMicros ?? null,
        })
        const existing = await this.ports.store.read(scope, runtimeId)

        if (existing)
            return await this.resumeRequest(
                principal,
                existing,
                requestDigest,
            )

        const plan = await this.approveLaunch(principal, request)

        if (plan.payment)
            await this.policy.requireAdmission({
                tenantId: scope.tenantId,
                payerId: plan.payment.payerId,
            })

        const now = this.ports.clock.now()
        const result = await this.ports.store.create({
            ...scope,
            runtimeId,
            requestId: request.requestId,
            requestDigest,
            requestedBy: principal,
            pin: request.pin,
            descriptor: plan.descriptor,
            descriptorDigest: runtimeDigest(plan.descriptor),
            target: {
                targetId: plan.target.targetId,
                kind: plan.target.kind,
                identityGeneration: plan.target.identity.generation,
            },
            epoch: 1,
            desired: 'running',
            phase: 'queued',
            reachable: true,
            startPrepared: false,
            startAcknowledged: false,
            stopAcknowledged: false,
            restarts: 0,
            restartEligible: false,
            outputs: [],
            payment: plan.payment,
            resourcesReleased: false,
            retainedMountIds: [],
            createdAt: now,
            updatedAt: now,
            version: 1,
        })

        return result.created
            ? await this.advance(result.record)
            : await this.resumeRequest(
                principal,
                result.record,
                requestDigest,
            )
    }

    async read(
        principal: RuntimePrincipal,
        runtimeId: string,
    ): Promise<{
        workload: WorkloadRecord
        accrued: {
            settledMicros: number
            unsettledReceipts: number
        }
    }> {
        const workload = await this.readAuthorized(
            principal,
            runtimeId,
            'workload.read',
        )

        return {
            workload,
            accrued: await this.metering.summarize(runtimeId),
        }
    }

    // Stopping keeps persistent volumes. Until the target confirms the exit,
    // the workload stays in the stopping phase.
    async stop(
        principal: RuntimePrincipal,
        runtimeId: string,
    ): Promise<WorkloadRecord> {
        const workload = await this.readAuthorized(
            principal,
            runtimeId,
            'workload.stop',
        )
        await this.access.requireAgentApproval({
            action: 'workload.stop',
            principal,
            subject: {
                runtimeId,
                epoch: workload.epoch,
                targetId: workload.target.targetId,
            },
        })

        await this.access.authorize(
            principal,
            'workload.stop',
            { runtimeId },
        )

        return await this.changeDesired(workload, 'stopped')
    }

    // Starts a stopped or suspended workload again on the same target and pin.
    async start(
        principal: RuntimePrincipal,
        request: WorkloadStartRequest,
    ): Promise<WorkloadRecord> {
        const workload = await this.readAuthorized(
            principal,
            request.runtimeId,
            'workload.read',
        )

        if (
            workload.desired === 'running'
            && !isTerminalPhase(workload.phase)
        )
            return await this.advance(workload)

        const resumable = workload.descriptor.lifecycle === 'service'
            ? isTerminalPhase(workload.phase)
            : workload.phase === 'suspended'

        if (
            !resumable
            || !workload.resourcesReleased
            || workload.dataDestruction
        )
            throw this.invalidState('The workload cannot be started in its current state.')

        const plan = await this.approveLaunch(
            principal,
            {
                requestId: workload.requestId,
                confirmedDigest: request.confirmedDigest,
                pin: workload.pin,
                workloadId: workload.descriptor.workloadId,
                targetId: workload.target.targetId,
                spendingLimitMicros: request.spendingLimitMicros,
            },
            workload,
        )

        if (plan.payment)
            await this.policy.requireAdmission({
                tenantId: workload.tenantId,
                payerId: plan.payment.payerId,
            })

        return await this.advance(
            await this.save(
                workload,
                {
                    ...this.nextEpoch(workload),
                    requestedBy: principal,
                    restarts: 0,
                    payment: plan.payment,
                    target: {
                        ...workload.target,
                        identityGeneration: plan.target.identity.generation,
                    },
                },
            ),
        )
    }

    // Changes the pin of a stopped service. Starting it is a separate paid
    // decision, and rolling back is a rollout to the earlier pin.
    async rollout(
        principal: RuntimePrincipal,
        request: WorkloadRolloutRequest,
    ): Promise<WorkloadRecord> {
        assertRevisionPin(request.pin)
        const workload = await this.readAuthorized(
            principal,
            request.runtimeId,
            'workload.read',
        )
        const resource = {
            runtimeId: workload.runtimeId,
            from: workload.pin,
            to: request.pin,
            instructionId: request.instructionId,
        }
        await this.access.authorize(
            principal,
            'workload.rollout',
            resource,
        )

        if (
            principal.kind === 'agent'
            && !request.instructionId
        )
            throw new RuntimeError('RUNTIME_ACCESS_DENIED', 'An agent needs the user instruction that requested this upgrade.')

        if (workload.version !== request.expectedVersion)
            throw this.staleState()

        if (
            workload.descriptor.lifecycle !== 'service'
            || !isTerminalPhase(workload.phase)
            || !workload.resourcesReleased
            || workload.dataDestruction
        )
            throw this.invalidState('Stop the service before changing its revision.')

        const {
            descriptor,
            target,
        } = await this.resolvePlacement(
            principal,
            request.pin,
            workload.descriptor.workloadId,
            workload.target.targetId,
        )

        if (descriptor.lifecycle !== 'service')
            throw this.invalidState('The selected revision is not a service.')

        for (const mountId of workload.retainedMountIds) {
            const currentMount = workload.descriptor.mounts.find(mount => mount.mountId === mountId)
            const nextMount = descriptor.mounts.find(mount => mount.mountId === mountId)

            if (
                !currentMount
                || !nextMount?.persistent
                || runtimeDigest(currentMount) !== runtimeDigest(nextMount)
            )
                throw new RuntimeError(
                    'RUNTIME_COMPATIBILITY_UNPROVEN',
                    'The selected revision would change a retained volume binding. Verify a data migration first.',
                )
        }

        const comparison = {
            runtimeId: workload.runtimeId,
            scope: readScope(workload),
            from: workload.pin,
            to: request.pin,
        }
        const report = await this.ports.compatibility.check(comparison)

        if (report.state !== 'compatible')
            throw new RuntimeError(
                'RUNTIME_COMPATIBILITY_UNPROVEN',
                'The selected revision is not verified as compatible with every bound view.',
                { report },
            )

        const reviewed = runtimeDigest([report, descriptor, target.identity.generation])
        await this.access.requireDecision(
            {
                action: 'workload.rollout',
                principal,
                subject: {
                    runtimeId: workload.runtimeId,
                    version: workload.version,
                    from: workload.pin,
                    to: request.pin,
                    targetId: target.targetId,
                    affectedNodeIds: report.affectedNodeIds,
                    evidenceDigest: report.evidenceDigest,
                    identityGeneration: target.identity.generation,
                    descriptorDigest: runtimeDigest(descriptor),
                    ...this.describeAccess(descriptor),
                },
            },
            request.confirmedDigest,
        )

        await this.access.authorize(
            principal,
            'workload.rollout',
            resource,
        )
        const current = await this.resolvePlacement(
            principal,
            request.pin,
            workload.descriptor.workloadId,
            workload.target.targetId,
        )
        const evidence = await this.ports.compatibility.check(comparison)

        if (reviewed !== runtimeDigest([evidence, current.descriptor, current.target.identity.generation]))
            throw this.staleState()

        return await this.save(
            workload,
            {
                pin: request.pin,
                previousPin: samePin(workload.pin, request.pin) ? workload.previousPin : workload.pin,
                image: undefined,
                descriptor,
                descriptorDigest: runtimeDigest(descriptor),
                requestedBy: principal,
            },
            evidence.canvasRevision,
        )
    }

    async destroyData(
        principal: RuntimePrincipal,
        request: WorkloadDataDestructionRequest,
    ): Promise<WorkloadRecord> {
        const workload = await this.readAuthorized(
            principal,
            request.runtimeId,
            'workload.read',
        )

        if (workload.version !== request.expectedVersion)
            throw this.staleState()

        if (!Array.isArray(request.mountIds))
            throw new RuntimeError('RUNTIME_INPUT_INVALID', 'Name the retained volumes to destroy.')

        const mountIds = [...new Set(request.mountIds)].sort()
        const resource = {
            runtimeId: workload.runtimeId,
            mountIds,
            version: workload.version,
            pin: workload.pin,
            targetId: workload.target.targetId,
            identityGeneration: workload.target.identityGeneration,
        }
        await this.access.authorize(
            principal,
            'workload.destroy-data',
            resource,
        )

        if (
            !isTerminalPhase(workload.phase)
            || !workload.resourcesReleased
            || workload.dataDestruction
        )
            throw this.invalidState('Stop the workload before destroying its data.')

        if (
            mountIds.length === 0
            || mountIds.some(mountId => !workload.retainedMountIds.includes(mountId))
        )
            throw new RuntimeError('RUNTIME_INPUT_INVALID', 'Name the retained volumes to destroy.')

        await this.access.requireDecision(
            {
                action: 'workload.destroy-data',
                principal,
                subject: resource,
            },
            request.confirmedDigest,
        )
        await this.access.authorize(
            principal,
            'workload.destroy-data',
            resource,
        )

        return await this.advance(
            await this.save(
                workload,
                {
                    dataDestruction: {
                        commandId: `${workload.runtimeId}:destroy:${workload.version}`,
                        mountIds,
                    },
                },
            ),
        )
    }

    // Host entry point for timers and target events. It carries no principal,
    // so it can only continue work that was already authorized.
    async reconcile(
        scope: RuntimeScope,
        runtimeId: string,
    ): Promise<WorkloadRecord> {
        const workload = await this.ports.store.read(scope, runtimeId)

        if (!workload)
            throw this.notFound()

        const next = await this.advance(workload)
        await this.recordStorage(next)

        return next
    }

    private async recordStorage(workload: WorkloadRecord): Promise<void> {
        if (
            !workload.payment
            || !workload.retainedMountIds.length
        )
            return

        const observe = this.dispatcher(workload).observeStorage

        if (!observe)
            throw new RuntimeError('RUNTIME_METERING_CONFLICT', 'The storage meter is unavailable.')

        const streamId = storageStreamId(workload.runtimeId)
        const usage = await observe({
            ...this.createRunRef(workload),
            afterUsageSequence: await this.metering.readCursor(streamId),
        })

        if (
            usage.some(interval => interval.resource !== 'storage-bytes')
            || !(await this.metering.record(
                workload,
                streamId,
                usage,
            ))
        )
            throw new RuntimeError('RUNTIME_METERING_CONFLICT', 'The storage meter has an incomplete interval.')
    }

    // One failing workload does not stop the recovery of the others.
    async recover(): Promise<{
        reconciled: number
        failures: Array<{
            runtimeId: string
            error: unknown
        }>
    }> {
        const failures: Array<{
            runtimeId: string
            error: unknown
        }> = []
        let reconciled = 0

        for await (const workload of this.ports.store.listUnfinished()) {
            try {
                await this.advance(workload)
                reconciled += 1
            } catch (error) {
                failures.push({
                    runtimeId: workload.runtimeId,
                    error,
                })
            }
        }

        return {
            reconciled,
            failures,
        }
    }

    // Suspends running paid compute once a confirmed exhaustion has outlived
    // its grace period. Work that never started stays queued.
    async enforceBalance(payer: RuntimePayer): Promise<PaidComputeState> {
        const state = await this.policy.evaluate(payer)

        if (!state.suspensionDue)
            return state

        for await (const workload of this.ports.store.listByPayer(payer)) {
            if (
                workload.desired !== 'running'
                || !workload.startPrepared
                || isTerminalPhase(workload.phase)
            )
                continue

            // A top-up may have arrived since the previous workload.
            const current = await this.policy.evaluate(payer)

            if (!current.suspensionDue)
                return current

            await this.changeDesired(workload, 'suspended')
        }

        return state
    }

    private async approveLaunch(
        principal: RuntimePrincipal,
        request: WorkloadLaunchRequest,
        existing?: WorkloadRecord,
    ): Promise<LaunchPlan> {
        const plan = await this.planLaunch(
            principal,
            request,
            existing,
        )
        const digest = runtimeDigest(plan.proposal)
        await this.access.requireDecision(plan.proposal, request.confirmedDigest)

        // The target, grants and quote can change while a reviewer decides.
        const current = await this.planLaunch(
            principal,
            request,
            existing,
        )

        if (digest !== runtimeDigest(current.proposal))
            throw this.staleState()

        return current
    }

    private async planLaunch(
        principal: RuntimePrincipal,
        request: WorkloadLaunchRequest,
        existing?: WorkloadRecord,
    ): Promise<LaunchPlan> {
        assertRevisionPin(request.pin)
        assertRuntimeId(request.targetId, 'The target ID')
        await this.access.authorize(
            principal,
            'workload.launch',
            {
                runtimeId: existing?.runtimeId,
                pin: request.pin,
                workloadId: request.workloadId,
                targetId: request.targetId,
            },
        )
        const {
            descriptor,
            target,
        } = await this.resolvePlacement(
            principal,
            request.pin,
            request.workloadId,
            request.targetId,
        )

        if (!target.connected)
            throw new RuntimeError('RUNTIME_TARGET_UNAVAILABLE', 'The selected target is not connected.')

        const quote = target.kind === 'cloud'
            ? await this.ports.billing.quote({
                scope: readScope(principal),
                targetId: target.targetId,
                resources: descriptor.resources,
                lifecycle: descriptor.lifecycle,
            })
            : undefined
        const payment = quote
            ? await this.authorizeSpending(
                principal,
                quote,
                target.targetId,
                request.spendingLimitMicros,
            )
            : undefined

        return {
            descriptor,
            target,
            payment,
            proposal: {
                action: 'workload.launch',
                principal,
                subject: {
                    runtimeId: existing?.runtimeId ?? this.createRuntimeId(
                        readScope(principal),
                        request.requestId,
                    ),
                    epoch: existing ? existing.epoch + 1 : 1,
                    pin: request.pin,
                    workloadId: descriptor.workloadId,
                    descriptorDigest: runtimeDigest(descriptor),
                    lifecycle: descriptor.lifecycle,
                    targetId: target.targetId,
                    targetKind: target.kind,
                    identityGeneration: target.identity.generation,
                    quote: quote ?? null,
                    spendingLimitMicros: payment?.spendingLimitMicros ?? null,
                    ...this.describeAccess(descriptor),
                },
            },
        }
    }

    private async resolvePlacement(
        principal: RuntimePrincipal,
        pin: RevisionPin,
        workloadId: string,
        targetId: string,
    ): Promise<{
        descriptor: WorkloadDescriptor
        target: RuntimeTarget
    }> {
        const descriptor = selectWorkload(
            await this.ports.revisions.read({
                principal,
                pin,
            }),
            pin,
            workloadId,
        )
        const target = assertTargetAccess(
            await this.ports.targets.read(
                readScope(principal),
                targetId,
            ),
            principal,
            this.ports.clock.now(),
        )
        assertTargetEligible(target, descriptor)

        return {
            descriptor,
            target,
        }
    }

    private async authorizeSpending(
        principal: RuntimePrincipal,
        quote: RuntimeQuote,
        targetId: string,
        spendingLimitMicros: number | undefined,
    ): Promise<WorkloadPayment> {
        if (
            spendingLimitMicros === undefined
            || !Number.isSafeInteger(spendingLimitMicros)
            || spendingLimitMicros < 1
        )
            throw new RuntimeError(
                'RUNTIME_SPENDING_LIMIT_REQUIRED',
                'Paid compute needs a positive spending limit.',
                { quote },
            )

        await this.access.authorize(
            principal,
            'compute.spend',
            {
                payerId: quote.payerId,
                targetId,
                rateId: quote.rateId,
                spendingLimitMicros,
            },
        )

        return {
            payerId: quote.payerId,
            currency: quote.currency,
            rateId: quote.rateId,
            spendingLimitMicros,
        }
    }

    // What the workload can reach, for the person or reviewer who decides.
    private describeAccess(descriptor: WorkloadDescriptor): Record<string, unknown> {
        return {
            resources: descriptor.resources,
            network: descriptor.network,
            secretRefs: descriptor.secrets.map(secret => secret.secretRef),
            persistentMountIds: descriptor.mounts.filter(mount => mount.persistent).map(mount => mount.mountId),
        }
    }

    private async resumeRequest(
        principal: RuntimePrincipal,
        workload: WorkloadRecord,
        requestDigest: string,
    ): Promise<WorkloadRecord> {
        await this.access.authorize(
            principal,
            'workload.read',
            { runtimeId: workload.runtimeId },
        )

        if (workload.requestDigest !== requestDigest)
            throw new RuntimeError('RUNTIME_REQUEST_CONFLICT', 'This request ID was already used for a different launch.')

        return await this.advance(workload)
    }

    private async readAuthorized(
        principal: RuntimePrincipal,
        runtimeId: string,
        action: 'workload.read' | 'workload.stop',
    ): Promise<WorkloadRecord> {
        const workload = await this.ports.store.read(
            readScope(principal),
            runtimeId,
        )

        // Both cases give the same answer, so the response does not reveal
        // whether the workload exists.
        if (
            !workload
            || !(await this.access.findGrant(
                principal,
                action,
                { runtimeId },
            ))
        )
            throw this.notFound()

        return workload
    }

    // Another controller winning a write is normal. Its saved state is
    // returned, and the next reconcile continues from there.
    private async advance(workload: WorkloadRecord): Promise<WorkloadRecord> {
        try {
            return await this.advanceStep(workload)
        } catch (error) {
            if (
                !(error instanceof RuntimeError)
                || error.code !== 'RUNTIME_STATE_CHANGED'
            )
                throw error

            return await this.ports.store.read(
                readScope(workload),
                workload.runtimeId,
            ) ?? workload
        }
    }

    private async advanceStep(workload: WorkloadRecord): Promise<WorkloadRecord> {
        if (workload.dataDestruction)
            return await this.finishDataDestruction(workload)

        if (workload.resourcesReleased)
            return workload

        if (isTerminalPhase(workload.phase))
            return await this.release(workload)

        if (workload.desired !== 'running')
            return await this.advanceStop(workload)

        return workload.startPrepared
            ? await this.observe(workload)
            : await this.advanceStart(workload)
    }

    // Everything that was true at launch is checked again here, because a
    // queued workload can wait for a long time.
    private async advanceStart(workload: WorkloadRecord): Promise<WorkloadRecord> {
        const { requestedBy } = workload
        const resource = {
            runtimeId: workload.runtimeId,
            pin: workload.pin,
            workloadId: workload.descriptor.workloadId,
            targetId: workload.target.targetId,
        }

        if (!(await this.access.findGrant(
            requestedBy,
            'workload.launch',
            resource,
        )))
            return await this.abandonStart(workload, 'RUNTIME_ACCESS_DENIED')

        const target = await this.ports.targets.read(
            readScope(workload),
            workload.target.targetId,
        )

        if (
            target
            && !target.connected
        )
            return await this.wait(workload, 'target')

        try {
            const descriptor = selectWorkload(
                await this.ports.revisions.read({
                    principal: requestedBy,
                    pin: workload.pin,
                }),
                workload.pin,
                workload.descriptor.workloadId,
            )
            assertTargetEligible(
                assertTargetAccess(
                    target,
                    workload,
                    this.ports.clock.now(),
                ),
                descriptor,
            )

            if (
                runtimeDigest(descriptor) !== workload.descriptorDigest
                || target?.identity.generation !== workload.target.identityGeneration
                || target.kind !== workload.target.kind
            )
                throw this.staleState()
        } catch (error) {
            if (!(error instanceof RuntimeError))
                throw error

            return await this.abandonStart(workload, error.code)
        }

        if (workload.payment) {
            if (!(await this.access.findGrant(
                requestedBy,
                'compute.spend',
                {
                    payerId: workload.payment.payerId,
                    targetId: workload.target.targetId,
                    rateId: workload.payment.rateId,
                    spendingLimitMicros: workload.payment.spendingLimitMicros,
                },
            )))
                return await this.abandonStart(workload, 'RUNTIME_ACCESS_DENIED')

            const { admission } = await this.policy.evaluate(this.readPayer(workload)!)

            if (admission !== 'open')
                return await this.wait(workload, admission === 'balance-exhausted' ? 'balance' : 'settlement')
        }

        const artifact = await this.ports.artifacts.resolve({
            buildId: `${workload.runtimeId}:${workload.descriptorDigest}`,
            runtimeId: workload.runtimeId,
            targetId: target!.targetId,
            identityGeneration: target!.identity.generation,
            scope: readScope(workload),
            pin: workload.pin,
            descriptor: workload.descriptor,
        })

        if (artifact.state === 'pending')
            return await this.wait(workload, 'artifact')

        if (artifact.state === 'failed')
            return await this.abandonStart(workload, artifact.code)

        let image: WorkloadRecord['image']

        try {
            image = assertResolvedImage(
                workload.descriptor,
                target!,
                artifact,
            )
        } catch {
            return await this.abandonStart(workload, 'RUNTIME_ARTIFACT_MISMATCH')
        }

        const funded = await this.ensureEnvelope(workload)

        if (funded.state === 'unknown')
            return await this.wait(workload, 'settlement')

        if (funded.state === 'denied')
            return funded.reason === 'balance'
                ? await this.wait(workload, 'balance')
                : await this.abandonStart(workload, 'RUNTIME_SPENDING_LIMIT_REACHED')

        const reservation = await this.ports.targets.reserve({
            reservationId: this.createReservationId(workload),
            targetId: workload.target.targetId,
            resources: workload.descriptor.resources,
        })

        if (reservation === 'unavailable')
            return await this.wait(funded.workload, 'capacity')

        return await this.sendStart(
            await this.save(
                funded.workload,
                {
                    phase: 'starting',
                    waitingFor: undefined,
                    image,
                    startPrepared: true,
                    retainedMountIds: [...new Set([
                        ...workload.retainedMountIds,
                        ...workload.descriptor.mounts.filter(mount => mount.persistent).map(mount => mount.mountId),
                    ])],
                },
            ),
        )
    }

    private async sendStart(workload: WorkloadRecord): Promise<WorkloadRecord> {
        const { descriptor } = workload
        const run = this.createRunRef(workload)
        const credentialHandle = await this.ports.credentials.issue({
            scope: readScope(workload),
            runtimeId: workload.runtimeId,
            epoch: workload.epoch,
            targetId: workload.target.targetId,
            identityGeneration: workload.target.identityGeneration,
            secretRefs: descriptor.secrets.map(secret => secret.secretRef),
        })
        let reply: Awaited<ReturnType<WorkloadDispatcher['start']>>

        try {
            reply = await this.dispatcher(workload).start({
                ...run,
                commandId: `${workload.runtimeId}:${workload.epoch}:start`,
                lifecycle: descriptor.lifecycle,
                image: workload.image!,
                entryPoint: descriptor.entryPoint,
                resources: descriptor.resources,
                health: descriptor.health,
                network: descriptor.network,
                secrets: descriptor.secrets,
                mounts: descriptor.mounts.map(
                    mount => ({
                        ...mount,
                        volumeId: this.createVolumeId(workload, mount.mountId),
                    }),
                ),
                credentialHandle,
            })
        } catch {
            // The run may exist. The next reconcile asks the target.
            return await this.save(workload, { reachable: false })
        }

        if (reply.outcome === 'rejected')
            return await this.release(await this.save(
                workload,
                {
                    phase: 'failed',
                    failureCode: reply.code,
                },
            ))

        return await this.save(
            workload,
            {
                startAcknowledged: true,
                reachable: true,
                lastObservedAt: this.ports.clock.now(),
            },
        )
    }

    private async advanceStop(workload: WorkloadRecord): Promise<WorkloadRecord> {
        if (!workload.startPrepared)
            return await this.release(await this.save(
                workload,
                {
                    phase: this.stoppedPhase(workload),
                    waitingFor: undefined,
                },
            ))

        if (workload.stopAcknowledged)
            return await this.observe(workload)

        try {
            await this.dispatcher(workload).stop({
                ...this.createRunRef(workload),
                commandId: `${workload.runtimeId}:${workload.epoch}:stop`,
                graceMs: workload.descriptor.cancellation.graceMs,
            })
        } catch {
            return await this.save(
                workload,
                {
                    phase: 'stopping',
                    reachable: false,
                },
            )
        }

        return await this.observe(await this.save(
            workload,
            {
                phase: 'stopping',
                stopAcknowledged: true,
                reachable: true,
            },
        ))
    }

    private async observe(workload: WorkloadRecord): Promise<WorkloadRecord> {
        const streamId = computeStreamId(workload.runtimeId, workload.epoch)
        const afterUsageSequence = workload.payment ? await this.metering.readCursor(streamId) : 0
        let observation: WorkloadObservation

        try {
            observation = await this.dispatcher(workload).observe({
                ...this.createRunRef(workload),
                afterUsageSequence,
            })
        } catch {
            return workload.reachable
                ? await this.save(workload, { reachable: false })
                : workload
        }

        if (
            observation.runtimeId !== workload.runtimeId
            || observation.epoch !== workload.epoch
            || observation.identityGeneration !== workload.target.identityGeneration
        )
            throw new RuntimeError('RUNTIME_OBSERVATION_MISMATCH', 'The target reported a different run.')

        // Usage is saved before the state it belongs to, so finishing a
        // workload can never drop its last intervals.
        const contiguous = await this.metering.record(
            workload,
            streamId,
            observation.usage,
        )

        if (
            observation.state === 'absent'
            && workload.desired === 'running'
            && !workload.startAcknowledged
        )
            return await this.advanceStart(workload)

        const seen = {
            reachable: true,
            lastObservedAt: observation.observedAt,
            startAcknowledged: workload.startAcknowledged || observation.state !== 'absent',
        }
        const outcome = this.readOutcome(workload, observation)

        if (!outcome) {
            const saved = await this.save(
                workload,
                {
                    ...seen,
                    phase: this.activePhase(workload, observation.state),
                    waitingFor: undefined,
                },
            )

            return saved.desired === 'running' ? await this.renewEnvelope(saved) : saved
        }

        if (
            workload.payment
            && (!contiguous || !observation.usageComplete)
        )
            return await this.save(
                workload,
                {
                    ...seen,
                    waitingFor: 'usage',
                },
            )

        return await this.release(await this.save(
            workload,
            {
                ...seen,
                ...outcome,
                outputs: observation.outputs,
                waitingFor: undefined,
            },
        ))
    }

    private activePhase(
        workload: WorkloadRecord,
        state: WorkloadObservation['state'],
    ): WorkloadPhase {
        if (workload.desired !== 'running')
            return 'stopping'

        if (
            state === 'ready'
            || state === 'running'
        )
            return state

        return 'starting'
    }

    // Returns nothing while the run has not reached a confirmed end.
    private readOutcome(
        workload: WorkloadRecord,
        observation: WorkloadObservation,
    ): Pick<WorkloadRecord, 'phase' | 'failureCode' | 'restartEligible'> | undefined {
        const { state } = observation

        if (['starting', 'running', 'ready'].includes(state))
            return undefined

        if (
            state === 'succeeded'
            && workload.descriptor.lifecycle === 'job'
        )
            return {
                phase: 'succeeded',
                failureCode: undefined,
                restartEligible: false,
            }

        if (workload.desired !== 'running') {
            // Without the fence, a delayed start could still arrive.
            if (
                state === 'absent'
                && !workload.stopAcknowledged
            )
                return undefined

            return {
                phase: this.stoppedPhase(workload),
                failureCode: observation.failureCode,
                restartEligible: false,
            }
        }

        return {
            phase: 'failed',
            failureCode: observation.failureCode ?? 'RUNTIME_EXITED',
            restartEligible: workload.descriptor.lifecycle === 'service',
        }
    }

    private async release(workload: WorkloadRecord): Promise<WorkloadRecord> {
        const results = await Promise.allSettled([
            this.ports.targets.release({
                reservationId: this.createReservationId(workload),
                targetId: workload.target.targetId,
            }),
            this.ports.credentials.revoke({
                runtimeId: workload.runtimeId,
                epoch: workload.epoch,
            }),
            workload.payment?.envelope
                ? this.ports.billing.closeEnvelope(workload.payment.envelope.envelopeId)
                : Promise.resolve(),
        ])

        if (results.some(result => result.status === 'rejected'))
            return workload.waitingFor === 'cleanup'
                ? workload
                : await this.save(workload, { waitingFor: 'cleanup' })

        const released = {
            resourcesReleased: true,
            waitingFor: undefined,
        }

        if (
            workload.phase === 'failed'
            && workload.desired === 'running'
            && workload.restartEligible
            && workload.restarts < workload.descriptor.restartLimit
        )
            return await this.save(
                workload,
                {
                    ...this.nextEpoch(workload),
                    restarts: workload.restarts + 1,
                },
            )

        return await this.save(workload, released)
    }

    private async finishDataDestruction(workload: WorkloadRecord): Promise<WorkloadRecord> {
        const { dataDestruction } = workload

        if (!dataDestruction)
            return workload

        try {
            await this.dispatcher(workload).destroyVolumes({
                ...this.createRunRef(workload),
                commandId: dataDestruction.commandId,
                volumeIds: dataDestruction.mountIds.map(mountId => this.createVolumeId(workload, mountId)),
            })
            await this.recordStorage(workload)
        } catch {
            return workload.reachable
                ? await this.save(workload, { reachable: false })
                : workload
        }

        return await this.save(
            workload,
            {
                reachable: true,
                dataDestruction: undefined,
                retainedMountIds: workload.retainedMountIds.filter(mountId => !dataDestruction.mountIds.includes(mountId)),
            },
        )
    }

    private async ensureEnvelope(workload: WorkloadRecord): Promise<
        | {
            state: 'funded'
            workload: WorkloadRecord
        }
        | { state: 'unknown' }
        | {
            state: 'denied'
            reason: 'balance' | 'limit'
        }
    > {
        const { payment } = workload
        const payer = this.readPayer(workload)

        if (
            !payment
            || !payer
            || (payment.envelope && payment.envelope.expiresAt > this.ports.clock.now())
        )
            return {
                state: 'funded',
                workload,
            }

        const sequence = (payment.envelope?.sequence ?? 0) + 1
        const envelopeId = `${workload.runtimeId}:${workload.epoch}:envelope:${sequence}`
        let reply: Awaited<ReturnType<RuntimeBilling['authorizeEnvelope']>>

        try {
            reply = await this.ports.billing.authorizeEnvelope({
                ...payer,
                envelopeId,
                runtimeId: workload.runtimeId,
                rateId: payment.rateId,
                limitMicros: payment.spendingLimitMicros,
            })
        } catch {
            return { state: 'unknown' }
        }

        if (reply.state === 'denied')
            return reply

        return {
            state: 'funded',
            workload: await this.save(
                workload,
                {
                    payment: {
                        ...payment,
                        envelope: {
                            envelopeId,
                            sequence,
                            expiresAt: reply.expiresAt,
                        },
                    },
                },
            ),
        }
    }

    // An outage or an empty balance leaves the run alone here, because only
    // enforceBalance may suspend for the balance. A refusal because the
    // user's own limit is spent ends the run.
    private async renewEnvelope(workload: WorkloadRecord): Promise<WorkloadRecord> {
        const result = await this.ensureEnvelope(workload)

        if (result.state === 'funded')
            return result.workload

        return result.state === 'denied'
            && result.reason === 'limit'
            ? await this.changeDesired(workload, 'suspended')
            : workload
    }

    private async changeDesired(
        workload: WorkloadRecord,
        desired: 'stopped' | 'suspended',
    ): Promise<WorkloadRecord> {
        let current = workload

        for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
            // A stop aimed at one run must not end a later one, and an
            // explicit stop is never weakened to a suspension.
            if (
                current.epoch !== workload.epoch
                || (desired === 'suspended' && current.desired === 'stopped')
            )
                return current

            if (
                isTerminalPhase(current.phase)
                || current.desired === desired
            )
                return await this.advance(current)

            const next = this.createNext(current, { desired })

            if (await this.ports.store.replace(next, current.version))
                return await this.advance(next)

            const latest = await this.ports.store.read(
                readScope(workload),
                workload.runtimeId,
            )

            if (!latest)
                throw this.notFound()

            current = latest
        }

        throw this.staleState()
    }

    private async wait(
        workload: WorkloadRecord,
        waitingFor: WorkloadWaitReason,
    ): Promise<WorkloadRecord> {
        return workload.waitingFor === waitingFor
            ? workload
            : await this.save(workload, { waitingFor })
    }

    // If a start may already be on its way, the target has to fence it before
    // the workload can be called finished.
    private async abandonStart(
        workload: WorkloadRecord,
        failureCode: string,
    ): Promise<WorkloadRecord> {
        if (workload.startPrepared)
            return await this.advanceStop(await this.save(
                workload,
                {
                    desired: 'stopped',
                    failureCode,
                },
            ))

        return await this.release(await this.save(
            workload,
            {
                phase: 'failed',
                failureCode,
                restartEligible: false,
                waitingFor: undefined,
            },
        ))
    }

    private nextEpoch(workload: WorkloadRecord): Partial<WorkloadRecord> {
        return {
            epoch: workload.epoch + 1,
            desired: 'running',
            phase: 'queued',
            waitingFor: undefined,
            reachable: true,
            image: undefined,
            startPrepared: false,
            startAcknowledged: false,
            stopAcknowledged: false,
            restartEligible: false,
            outputs: [],
            failureCode: undefined,
            resourcesReleased: false,
            payment: workload.payment ? {
                ...workload.payment,
                envelope: undefined,
            } : undefined,
        }
    }

    private stoppedPhase(workload: WorkloadRecord): WorkloadPhase {
        if (workload.desired === 'suspended')
            return 'suspended'

        return workload.descriptor.lifecycle === 'job' ? 'cancelled' : 'stopped'
    }

    private createNext(
        workload: WorkloadRecord,
        patch: Partial<WorkloadRecord>,
    ): WorkloadRecord {
        return {
            ...workload,
            ...patch,
            updatedAt: this.ports.clock.now(),
            version: workload.version + 1,
        }
    }

    private async save(
        workload: WorkloadRecord,
        patch: Partial<WorkloadRecord>,
        canvasRevision?: number,
    ): Promise<WorkloadRecord> {
        const next = this.createNext(workload, patch)

        if (!(await this.ports.store.replace(
            next,
            workload.version,
            canvasRevision,
        )))
            throw this.staleState()

        return next
    }

    private dispatcher(workload: WorkloadRecord): WorkloadDispatcher {
        return this.ports.dispatchers[workload.target.kind]
    }

    private readPayer(workload: WorkloadRecord): RuntimePayer | undefined {
        return workload.payment ? {
            tenantId: workload.tenantId,
            payerId: workload.payment.payerId,
        } : undefined
    }

    private createRunRef(workload: WorkloadRecord): WorkloadRunRef {
        return {
            ...readScope(workload),
            runtimeId: workload.runtimeId,
            epoch: workload.epoch,
            targetId: workload.target.targetId,
            identityGeneration: workload.target.identityGeneration,
        }
    }

    private createRuntimeId(
        scope: RuntimeScope,
        requestId: string,
    ): string {
        return `run-${runtimeDigest([
            scope.tenantId,
            scope.workspaceId,
            requestId,
        ])}`
    }

    private createReservationId(workload: WorkloadRecord): string {
        return `${workload.runtimeId}:${workload.epoch}:reservation`
    }

    // Independent of the epoch, so a restart mounts the same data.
    private createVolumeId(
        workload: WorkloadRecord,
        mountId: string,
    ): string {
        return `${workload.runtimeId}:volume:${mountId}`
    }

    private notFound(): RuntimeError {
        return new RuntimeError('RUNTIME_NOT_FOUND', 'The workload is unavailable.')
    }

    private staleState(): RuntimeError {
        return new RuntimeError('RUNTIME_STATE_CHANGED', 'The workload changed. Review its current state.')
    }

    private invalidState(message: string): RuntimeError {
        return new RuntimeError('RUNTIME_STATE_INVALID', message)
    }
}
