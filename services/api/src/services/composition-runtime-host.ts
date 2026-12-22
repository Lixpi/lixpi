import { readFile } from 'node:fs/promises'
import {
    type CompositionRuntimePorts,
    type CompositionPolicyPort,
    type RuntimePrincipal,
    type RuntimeTarget,
    type WorkloadDispatcher,
} from '@lixpi/capability-system/backend'
import {
    type CompositionScope,
} from '../models/composition-contracts.ts'
import { CompositionRuntimeStorage } from './composition-runtime-storage.ts'
import Workspace from '../models/workspace.ts'
import { compositionRegistry } from '../capability-system/composition-adapter.ts'

type HostCall = <T>(
    method: string,
    payload: unknown,
    signal?: AbortSignal,
) => Promise<T>

export const runtimeHost = (
    principal: RuntimePrincipal,
    fetcher = globalThis.fetch,
): HostCall =>
async <T>(
    method: string,
    payload: unknown,
    signal?: AbortSignal,
) => {
    const address = process.env.COMPOSITION_RUNTIME_HOST
    const credential = process.env.COMPOSITION_RUNTIME_TOKEN_FILE

    if (
        !address
        || !credential
    )
        throw new Error('COMPOSITION_RUNTIME_NOT_CONFIGURED')

    const url = new URL(address)

    if (
        url.protocol !== 'https:'
        || url.username
        || url.password
        || url.search
        || url.hash
        || url.pathname !== '/'
        || !/^[a-z-]+\/[a-z-]+$/.test(method)
    )
        throw new Error('INVALID_COMPOSITION_RUNTIME_HOST')

    const token = (await readFile(credential, 'utf8')).trim()

    if (!token)
        throw new Error('COMPOSITION_RUNTIME_NOT_CONFIGURED')

    const timeout = AbortSignal.timeout(30000)
    const response = await fetcher(
        new URL(`/v1/${  method}`, url),
        {
            method: 'POST',
            redirect: 'error',
            headers: {
                authorization: `Bearer ${  token}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({
                principal,
                payload,
            }),
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        },
    )

    if (
        !response.ok
        || !response.body
        || !response.headers.get('content-type')?.startsWith('application/json')
    )
        throw new Error('COMPOSITION_RUNTIME_UNAVAILABLE')

    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0

    try {
        for (;;) {
            const {
                done,
                value,
            } = await reader.read()

            if (done)
                break

            size += value.length

            if (size > 1024 * 1024)
                throw new Error('COMPOSITION_RUNTIME_RESPONSE_TOO_LARGE')

            chunks.push(value)
        }
    } finally {
        await reader.cancel()
    }

    const envelope = JSON.parse(
        Buffer.concat(chunks).toString('utf8'),
    )

    if (
        envelope?.tenantId !== principal.tenantId
        || envelope.workspaceId !== principal.workspaceId
        || !Object.hasOwn(envelope, 'result')
    )
        throw new Error('COMPOSITION_RUNTIME_SCOPE_MISMATCH')

    return envelope.result as T
}

const dispatcher = (
    call: HostCall,
    kind: 'cloud' | 'customer',
): WorkloadDispatcher => ({
    start: command => call(`${kind  }/start`, command),
    stop: command => call(`${kind  }/stop`, command),
    observe: command => call(`${kind  }/observe`, command),
    observeStorage: command => call(`${kind  }/storage`, command),
    destroyVolumes: command => call(`${kind  }/destroy-volumes`, command),
})

const setting = (value: string | undefined): number => {
    if (
        !value
        || !/^\d+$/.test(value)
        || !Number.isSafeInteger(
            Number(value),
        )
    )
        throw new Error('COMPOSITION_COMPUTE_POLICY_REQUIRED')

    return Number(value)
}

export type TargetEvidence = {
    target: RuntimeTarget
    validatedGeneration: string
    isolationChecked: boolean
    meteringChecked: boolean
    gpuModels: string[]
    startupMs: number
    measuredCostMicros: number
    expiresAt: number
}

// Qualification comes from the operator's verifier, never a client or an
// environment supplied by a workspace. Evidence expires with the target key.
export const qualifiedTarget = (
    scope: CompositionScope,
    evidence: TargetEvidence,
): RuntimeTarget => {
    const { target } = evidence

    if (
        target.tenantId !== scope.organizationId
        || !target.workspaceIds.includes(scope.workspaceId)
        || !target.isolation.evidenceId
        || !['vm', 'microvm'].includes(target.isolation.boundary)
        || target.isolation.dedicatedToWorkload !== true
        || target.isolation.defaultDenyNetwork !== true
        || target.isolation.freshWritableState !== true
        || target.identity.generation !== evidence.validatedGeneration
        || !Number.isSafeInteger(evidence.expiresAt)
        || evidence.expiresAt <= Date.now()
        || !Number.isSafeInteger(target.identity.expiresAt)
        || target.identity.expiresAt <= Date.now()
        || evidence.isolationChecked !== true
        || evidence.meteringChecked !== true
        || !Number.isFinite(evidence.startupMs)
        || evidence.startupMs <= 0
        || !Number.isSafeInteger(evidence.measuredCostMicros)
        || evidence.measuredCostMicros < 0
        || target.gpus.some(gpu => !evidence.gpuModels.includes(gpu.model))
    )
        throw new Error('COMPOSITION_TARGET_UNVERIFIED')

    return {
        ...target,
        identity: {
            ...target.identity,
            expiresAt: Math.min(target.identity.expiresAt, evidence.expiresAt),
        },
    }
}

export const runtimePorts = (
    scope: CompositionScope,
    kind: RuntimePrincipal['kind'],
    policy: CompositionPolicyPort,
    storage = new CompositionRuntimeStorage(),
): CompositionRuntimePorts => {
    const principal: RuntimePrincipal = {
        tenantId: scope.organizationId,
        workspaceId: scope.workspaceId,
        principalId: scope.userId,
        kind,
    }
    const call = runtimeHost(principal)
    const maintenance = setting(process.env.COMPOSITION_MAINTENANCE_INTERVAL_MS)

    if (
        maintenance < 1000
        || maintenance > 2147483647
    )
        throw new Error('COMPOSITION_MAINTENANCE_REQUIRED')

    return {
        principal,
        policy,
        clock: { now: Date.now },
        settings: {
            exhaustionGraceMs: setting(process.env.COMPOSITION_EXHAUSTION_GRACE_MS),
            lowBalanceMicros: setting(process.env.COMPOSITION_LOW_BALANCE_MICROS),
        },
        accounts: storage.accounts,
        journal: storage.journal,
        store: storage.workloads,
        listWorkloads: () => storage.listWorkspace(principal),
        destroy: (runtimeId, version) => storage.destroyWorkload(
            principal,
            runtimeId,
            version,
        ),
        operations: storage.operations,
        transfers: storage.transfers,
        targets: storage.targets,
        listTargets: async () => {
            const inventory = await call<TargetEvidence[]>('targets/qualified', {})

            for (const record of inventory) {
                const target = qualifiedTarget(scope, record)

                if (!await storage.enrollTarget(target))
                    throw new Error('COMPOSITION_TARGET_CHANGED')
            }

            return (await storage.listTargets(principal)).filter(
                target =>
                    inventory.some(
                        entry => entry.target.targetId === target.targetId && entry.target.identity.generation === target.identity.generation,
                    ),
            )
        },
        authorization: {
            authorize: async request => {
                policy.signal.throwIfAborted()
                const grant = await call<{
                    grantId: string
                    expiresAt: number
                } | null>(
                    'access/authorize',
                    request,
                    policy.signal,
                )

                return grant
                    && typeof grant.grantId === 'string'
                    && grant.grantId
                    && Number.isSafeInteger(grant.expiresAt)
                    ? grant
                    : undefined
            },
        },
        revision: async pin => {
            const registry = compositionRegistry()
            const [record, descriptor] = await Promise.all([
                registry.getRevision(scope, pin),
                registry.getFile(
                    scope,
                    pin,
                    'runtime.json',
                ),
            ])
            const { parseCompositionManifest } = await import('@lixpi/svg-shapes-library/compositions')
            const manifest = parseCompositionManifest({
                ...record.content.manifest as object,
                pin,
            })

            return {
                manifest,
                descriptor,
            }
        },
        canvas: async () => {
            const workspace = await Workspace.getWorkspace({
                workspaceId: scope.workspaceId,
                userId: scope.userId,
            })

            if (
                'error' in workspace
                || workspace.deletingAt
                || workspace.organizationId !== scope.organizationId
                || !workspace.canvasStateUpdatedAt
            )
                throw new Error('COMPOSITION_BINDINGS_UNAVAILABLE')

            return {
                state: workspace.canvasState,
                revision: workspace.canvasStateUpdatedAt,
            }
        },
        notices: { send: request => call('billing/notify', request) },
        billing: {
            quote: request => call('billing/quote', request),
            readBalance: payer => call('billing/balance', payer),
            authorizeEnvelope: request => call('billing/authorize', request),
            closeEnvelope: envelopeId => call('billing/close', { envelopeId }),
            settle: receipt => call('billing/settle', receipt),
        },
        artifacts: { resolve: request => call('artifacts/resolve', request) },
        credentials: {
            issue: request => call('credentials/issue', request),
            revoke: request => call('credentials/revoke', request),
        },
        dispatchers: {
            cloud: dispatcher(call, 'cloud'),
            customer: dispatcher(call, 'customer'),
        },
        workloadOperations: {
            invoke: ({
                signal,
                ...payload
            }) => call(
                'workloads/invoke',
                payload,
                signal,
            ),
        },
        externalOperations: {
            readConnection: (scope, connectionId) => call(
                'external/connection',
                {
                    scope,
                    connectionId,
                },
            ),
            invoke: ({
                signal,
                ...payload
            }) => call(
                'external/invoke',
                payload,
                signal,
            ),
        },
        sources: { describe: request => call('data/describe', request) },
        mover: {
            move: request => call('data/move', request),
            observe: transferId => call('data/observe', { transferId }),
            revoke: transferId => call('data/revoke', { transferId }),
        },
    }
}
