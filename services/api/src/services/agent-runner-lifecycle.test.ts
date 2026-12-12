import {
    type AgentFileGrantSelection,
    type AgentHelperLaunchGrant,
    type AgentHelperLaunchPolicy,
    type AgentTierBand,
} from '@lixpi/constants'
import { createHash } from 'node:crypto'
import {
    afterEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import User from '../models/user.ts'
import { AgentRunnerLifecycle } from './agent-runner-lifecycle.ts'
import { getAgentRunnerClaudeProfileScope, getAgentRunnerCustomerId } from './account-orchestration-options.ts'

const scope = {
    organizationId: 'org',
    workspaceId: 'space',
    conversationAssetId: 'chat',
    sessionGeneration: 1,
    participantId: 'helper',
}
const command = {
    kind: 'request-child',
    childParticipantId: 'helper',
    parentParticipantId: 'lixpi',
    harness: 'codex',
    runnerId: 'runner',
    profileId: 'default',
}
const intent = {
    kind: 'launch-child',
    participantId: 'helper',
    actorUserId: 'user',
    sessionCommandSeq: 1,
    sessionGeneration: 1,
    commandId: 'request',
}
const meta = {
    ...scope,
    ownerUserId: 'user',
    revision: 1,
}
const instanceFor = (request: {
    customerId: string
    launchRequestId: string
}) =>
    `sbx-${createHash('sha256').update(JSON.stringify([request.customerId, request.launchRequestId])).digest('hex').slice(0, 32)}`

type FixtureOptions = {
    standalone?: boolean
    claude?: boolean
    signedOut?: boolean
    preflightFailure?: 'claude-sign-in-required' | 'engine-failure'
    inspectUnavailable?: boolean
    mismatchedProfileScope?: boolean
    mode?: 'customer-api-key' | 'customer-sign-in' | 'lixpi-metered'
    defaultSelection?: boolean
    secondCandidate?: boolean
    takeover?: boolean
    hosted?: boolean
    offline?: boolean
    mismatchedAuth?: boolean
    lostLaunchReply?: boolean
    inspectedLeaseMs?: number
    custom?: 'negotiated' | 'missing' | 'unversioned'
    customModelId?: string
    reasoningEffort?: string
    fileGrants?: AgentFileGrantSelection[]
    parentParticipantId?: string
    expectedAuthMode?: 'customer-api-key' | 'customer-sign-in' | 'lixpi-metered'
    agentActor?: boolean
    helperLaunch?: AgentHelperLaunchPolicy
    delegateGrant?: Partial<AgentHelperLaunchGrant>
    spawnChain?: string[]
    roomierSecondRunner?: boolean
    tierBand?: AgentTierBand
    preferencesChangeAtReservation?: boolean
}

const setup = (configuration: FixtureOptions = {}) => {
    // `spawnChain` lists the helper's ancestors below the lead, nearest first.
    const ancestors = [...(configuration.spawnChain ?? []), configuration.parentParticipantId ?? 'lixpi']
    const rows = new Map<string, unknown>([
        ['META', meta],
        ['PARTICIPANT#helper', {
            participantId: 'helper',
            sessionGeneration: 1,
            state: 'requested',
            spawnedBy: {
                participantId: ancestors[0],
                commandId: 'request',
            },
        }],
        ...(configuration.spawnChain ?? []).map((participantId, index) => [`PARTICIPANT#${participantId}`, {
            participantId,
            sessionGeneration: 1,
            state: 'available',
            spawnedBy: {
                participantId: ancestors[index + 1],
                commandId: `spawn-${participantId}`,
            },
        }] as const),
    ])
    const profile = {
        profileId: 'default',
        owner: 'customer',
        harness: configuration.custom ? 'custom' : configuration.claude ? 'claude-code' : 'codex',
        authModes: ['customer-api-key', 'lixpi-metered', ...(configuration.claude ? ['customer-sign-in'] : [])],
        fileResources: [{
            resourceId: 'project',
            revision: 'v1',
            label: 'Project',
            accessModes: ['read-only'],
        }],
    }
    const location = configuration.hosted ? 'lixpi-hosted' : 'customer'
    const participantCommand = {
        ...command,
        ...(configuration.custom && { harness: 'custom' }),
        ...(configuration.claude && { harness: 'claude-code' }),
        ...(configuration.defaultSelection && {
            runnerId: undefined,
            profileId: undefined,
        }),
        ...(configuration.parentParticipantId && { parentParticipantId: configuration.parentParticipantId }),
        ...(configuration.fileGrants && { fileGrants: configuration.fileGrants }),
        ...(configuration.expectedAuthMode && { expectedAuthMode: configuration.expectedAuthMode }),
        ...(configuration.tierBand && { tierBand: configuration.tierBand }),
    }
    const grant = {
        ...scope,
        purpose: 'takeover',
        grantId: 'takeover-grant',
        parentParticipantId: 'lixpi',
        runnerId: 'runner',
        profileId: 'default',
        maxLaunches: 1,
    }
    const hooks: {
        reserve?: () => Promise<void>
        launch?: () => Promise<void>
        beforeBind?: () => Promise<void>
    } = {}
    let currentPreferencesRevision = 3
    const read = vi.fn(async (_pk: string, key: string) => {
        if (key.startsWith('SESSION_COMMAND#'))
            return {
                commandId: 'request',
                sessionGeneration: 1,
                actor: configuration.agentActor
                    ? {
                        kind: 'participant',
                        participantId: participantCommand.parentParticipantId,
                        userId: 'user',
                    }
                    : {
                        kind: 'user',
                        userId: 'user',
                    },
                command: participantCommand,
            }

        return rows.get(key)
    })
    const put = (pk: string, sk: string, value: unknown) => ({
        pk,
        sk,
        value,
    })
    const remove = (pk: string, sk: string) => ({
        pk,
        sk,
        remove: true,
    })
    const commit = vi.fn(async (operations: Array<{
        sk?: string
        value?: unknown
        remove?: boolean
        type?: string
        key?: {
            sk?: string
            userId?: string
        }
        conditionExpression?: string
        expressionAttributeValues?: Record<string, unknown>
    }>) => {
        if (operations.some(operation => operation.sk?.startsWith('RUNNER_LAUNCH#'))) {
            if (configuration.preferencesChangeAtReservation)
                currentPreferencesRevision++

            const preferencesCheck = operations.find(operation => operation.type === 'check'
                && operation.key?.userId === 'user'
                && operation.conditionExpression?.includes('#prefs.#rev = :r'))

            if (preferencesCheck?.expressionAttributeValues?.[':r'] !== currentPreferencesRevision) {
                const error = new Error('Runner preferences changed after profile selection')
                error.name = 'ConditionalCheckFailedException'

                throw error
            }
        }

        const stopFence = operations.find(operation => operation.type === 'check' && operation.key?.sk?.startsWith('RUNNER_STOP#'))

        if (stopFence) {
            await hooks.beforeBind?.()

            if (rows.has(stopFence.key!.sk!)) {
                const error = new Error('Runner stop won the binding transaction')
                error.name = 'ConditionalCheckFailedException'

                throw error
            }
        }

        for (const operation of operations) {
            if (
                operation.sk
                && operation.value
            ) {
                rows.set(operation.sk, operation.value)

                if (operation.sk.startsWith('RUNNER_LAUNCH#'))
                    await hooks.reserve?.()
            }

            if (
                operation.sk
                && operation.remove
            )
                rows.delete(operation.sk)
        }
    })
    const options = {
        revision: 3,
        defaults: {
            placement: location,
            authMode: configuration.mode ?? 'customer-api-key',
        },
        launchGrants: [
            ...(configuration.takeover ? [grant] : []),
            ...(configuration.delegateGrant ? [{
                ...grant,
                purpose: 'delegate',
                grantId: 'delegate-grant',
                maxLaunches: 2,
                ...configuration.delegateGrant,
            }] : []),
        ] as unknown[],
        overrides: [],
        ...(configuration.helperLaunch && { helperLaunch: configuration.helperLaunch }),
    } as Record<string, unknown>
    vi.spyOn(User, 'get').mockResolvedValue({ preferences: { orchestration: options } } as never)
    const inventory = vi.fn(async (runnerId: string) => configuration.offline
        ? undefined
        : {
            location,
            freeSlots: configuration.roomierSecondRunner
                && runnerId === 'runner-two'
                ? 3
                : 1,
            accepting: true,
            profiles: [profile],
        })
    const enrollment = vi.fn(() => ({
        runnerId: 'runner',
        customerId: getAgentRunnerCustomerId('issuer-subject'),
        ...(configuration.claude && { capabilities: ['claude-customer-sign-in'] }),
        location,
        profileIds: ['default'],
    }))
    const listEnrolledProfiles = vi.fn(() => [
        {
            runnerId: 'runner',
            profileId: 'default',
            location,
        },
        ...(configuration.secondCandidate ? [{
            runnerId: 'runner-two',
            profileId: 'default',
            location,
        }] : []),
    ])
    let billing: {
        authMode: string
        billingPrincipalId: string
        profileScope?: string
    } | undefined
    const request = vi.fn(async (_subject: string, payload: Record<string, any>) => {
        if (payload.kind === 'launch') {
            if (configuration.preflightFailure)
                return {
                    ok: false,
                    code: configuration.preflightFailure,
                }

            billing = {
                authMode: configuration.mismatchedAuth ? 'customer-sign-in' : payload.request.authMode,
                billingPrincipalId: payload.request.billingPrincipalId,
                profileScope: configuration.mismatchedProfileScope ? 'a'.repeat(64) : payload.request.profileScope,
            }
            await hooks.launch?.()

            if (configuration.lostLaunchReply)
                throw new Error('TIMEOUT')
        }

        if (
            payload.kind === 'inspect'
            && configuration.inspectUnavailable
        )
            return {
                ok: false,
                code: 'unavailable',
            }

        if (payload.kind === 'stop')
            return {
                ok: true,
                cancellation: {
                    target: payload.target,
                    launchRequestId: payload.cancellation.launchRequestId,
                },
            }

        const target = payload.request
            ? {
                ...payload.request,
                instanceId: instanceFor(payload.request),
            }
            : payload.target

        return {
            ok: true,
            instance: {
                ...target,
                ...billing,
                profileId: 'default',
                availability: payload.kind === 'bind' ? 'ready' : 'starting',
                leaseExpiresAt: payload.kind === 'inspect'
                    ? Date.now() + (configuration.inspectedLeaseMs ?? 30_000)
                    : payload.kind === 'renew' ? payload.leaseExpiresAt : Date.now() + 30_000,
                harness: profile.harness,
                ...(payload.kind === 'inspect' && configuration.signedOut && {
                    nativePreparationFailure: 'claude-sign-in-required',
                }),
                ...(payload.kind === 'inspect' && configuration.custom !== 'missing' && !configuration.signedOut && {
                    nativeBinding: configuration.custom ? {
                        ...(configuration.custom === 'negotiated' && { customProtocolVersion: 1 }),
                        nativeResumeHandle: 'custom-thread',
                        ...(configuration.customModelId && { modelId: configuration.customModelId }),
                        supportedOperations: ['prompt'],
                    } : {
                        modelId: 'gpt-6.2-sol',
                        ...(configuration.reasoningEffort !== undefined && { reasoningEffort: configuration.reasoningEffort }),
                        supportedOperations: ['interrupt'],
                    },
                }),
            },
        }
    })
    const reconnect = vi.fn(async () => ({ status: 'accepted' }))
    const service = new AgentRunnerLifecycle(
        {
            read,
            commit,
            put,
            replace: put,
            remove,
            tableName: 'sessions',
        } as never,
        {
            inventory,
            enrollment,
            listEnrolledProfiles,
        } as never,
        { request } as never,
        {
            authorize: async () => ({
                organizationId: 'org',
                workspaceId: 'space',
                userId: 'user',
                ...(configuration.standalone ? {
                    runnerIdentity: {
                        identityKey: 'issuer-subject',
                        subject: 'user',
                    },
                } : {
                    account: {
                        identityKey: 'issuer-subject',
                        subject: 'user',
                        tokenExpiresAt: Date.now() + 60_000,
                    },
                }),
                fences: [],
            }),
            service: () => ({ sessions: { command: reconnect } }),
        } as never,
    )

    return {
        service,
        commit,
        request,
        rows,
        reconnect,
        hooks,
        options,
        clear: () => rows.set('META', {
            ...meta,
            revision: 2,
            sessionClosedAt: 10,
            sessionClearRequestedAt: 10,
        }),
    }
}

const takeoverIntent = {
    ...intent,
    takeoverLaunch: {
        grantId: 'takeover-grant',
        leadRevision: 0,
        eligibleTierIds: ['luna'],
    },
}

afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
})

describe('agent runner lifecycle', () => {
    it.each([false, true])('derives the Settings profile for an enrolled Claude subscription (standalone %s)', async standalone => {
        vi.stubEnv('ENVIRONMENT', 'local')
        vi.stubEnv('STAGE', 'Shelby-local')
        vi.stubEnv('AGENT_NATIVE_SANDBOX_RUNNER_ID', 'runner')
        const {
            service,
            request,
            rows,
        } = setup({
            standalone,
            claude: true,
            mode: 'customer-sign-in',
        })
        const profileScope = getAgentRunnerClaudeProfileScope('Shelby-local', 'issuer-subject')

        expect(await service.apply(meta as never, intent as never)).toEqual({ status: 'delivered' })
        const launch = request.mock.calls.find(([, payload]) => payload.kind === 'launch')
        expect(launch?.[1].request).toMatchObject({
            authMode: 'customer-sign-in',
            profileScope,
            grants: [],
        })
        expect(rows.get('PARTICIPANT_BINDING#1#helper')).toMatchObject({
            claudeProfileScope: profileScope,
            userId: 'user',
        })
    })

    it('reports confirmed subscription sign-in required after it stops the same launch', async () => {
        vi.stubEnv('ENVIRONMENT', 'local')
        vi.stubEnv('STAGE', 'Shelby-local')
        vi.stubEnv('AGENT_NATIVE_SANDBOX_RUNNER_ID', 'runner')
        const {
            service,
            request,
            rows,
        } = setup({
            claude: true,
            mode: 'customer-sign-in',
            signedOut: true,
        })
        const expected = {
            status: 'waiting',
            reason: 'CONVERSATION_CLAUDE_SIGN_IN_REQUIRED',
        }

        expect(await service.apply(meta as never, intent as never)).toEqual(expected)
        expect(await service.apply(meta as never, intent as never)).toEqual(expected)
        expect(request.mock.calls.map(([, message]) => message.kind)).toEqual(['launch', 'inspect', 'stop'])
        expect(request.mock.calls[0]?.[1].request.authMode).toBe('customer-sign-in')
        expect(rows.get('PARTICIPANT_BINDING#1#helper')).toBeUndefined()
    })

    it.each([
        {
            code: 'claude-sign-in-required',
            status: 'waiting',
            reason: 'CONVERSATION_CLAUDE_SIGN_IN_REQUIRED',
            operations: ['launch', 'stop'],
        },
        {
            code: 'engine-failure',
            status: 'unknown',
            reason: 'CONVERSATION_LAUNCH_OUTCOME_UNKNOWN',
            operations: ['launch'],
        },
    ] as const)('distinguishes subscription preflight failure $code without opening a session', async ({
        code,
        status,
        reason,
        operations,
    }) => {
        vi.stubEnv('ENVIRONMENT', 'local')
        vi.stubEnv('STAGE', 'Shelby-local')
        vi.stubEnv('AGENT_NATIVE_SANDBOX_RUNNER_ID', 'runner')
        const {
            service,
            request,
        } = setup({
            claude: true,
            mode: 'customer-sign-in',
            preflightFailure: code,
        })

        expect(await service.apply(meta as never, intent as never)).toEqual({
            status,
            reason,
        })
        expect(request.mock.calls.map(([, message]) => message.kind)).toEqual(operations)
    })

    it('reconciles a lost launch reply with the durable instance and renews its lease before binding', async () => {
        const {
            service,
            request,
            rows,
        } = setup({
            lostLaunchReply: true,
            inspectedLeaseMs: 1_000,
        })

        expect(await service.apply(meta as never, intent as never)).toMatchObject({ status: 'delivered' })
        expect(request.mock.calls.map(([, payload]) => payload.kind)).toEqual(['launch', 'inspect', 'renew', 'bind'])
        const [launch, inspect, renew, bind] = request.mock.calls.map(([, payload]) => payload)
        expect(inspect.target.instanceId).toBe(instanceFor(launch.request))
        expect(renew.target).toEqual(inspect.target)
        expect(renew.leaseExpiresAt).toBeGreaterThan(Date.now() + 1_000)
        expect(bind.target).toEqual(inspect.target)
        expect(rows.get('PARTICIPANT_BINDING#1#helper')).toMatchObject({ instanceId: inspect.target.instanceId })
    })

    it('keeps the same ticket pending when neither launch nor inspection acknowledges it', async () => {
        const {
            service,
            request,
            rows,
        } = setup({
            lostLaunchReply: true,
            inspectUnavailable: true,
        })

        const pending = {
            status: 'unknown',
            reason: 'CONVERSATION_LAUNCH_OUTCOME_UNKNOWN',
        }
        expect(await service.apply(meta as never, intent as never)).toEqual(pending)
        expect(await service.apply(meta as never, intent as never)).toEqual(pending)
        const launches = request.mock.calls.filter(([, payload]) => payload.kind === 'launch')
        expect(launches).toHaveLength(2)
        expect(launches[0][1].request).toEqual(launches[1][1].request)
        expect(rows.get('PARTICIPANT_BINDING#1#helper')).toBeUndefined()
    })

    it('leaves temporary subscription inspection failures pending', async () => {
        vi.stubEnv('ENVIRONMENT', 'local')
        vi.stubEnv('STAGE', 'Shelby-local')
        vi.stubEnv('AGENT_NATIVE_SANDBOX_RUNNER_ID', 'runner')
        const {
            service,
            request,
        } = setup({
            claude: true,
            mode: 'customer-sign-in',
            inspectUnavailable: true,
        })

        expect(await service.apply(meta as never, intent as never)).toEqual({
            status: 'unknown',
            reason: 'CONVERSATION_NATIVE_BINDING_PENDING',
        })
        expect(request.mock.calls.map(([, message]) => message.kind)).toEqual(['launch', 'inspect'])
    })

    it('stops Claude before binding if the runner attests a different native profile', async () => {
        vi.stubEnv('ENVIRONMENT', 'local')
        vi.stubEnv('STAGE', 'Shelby-local')
        vi.stubEnv('AGENT_NATIVE_SANDBOX_RUNNER_ID', 'runner')
        const {
            service,
            request,
            rows,
        } = setup({
            claude: true,
            mode: 'customer-sign-in',
            mismatchedProfileScope: true,
        })

        expect(await service.apply(meta as never, intent as never)).toMatchObject({ status: 'waiting' })
        expect(request.mock.calls.map(([, message]) => message.kind)).toEqual(['launch', 'stop'])
        expect(rows.get('PARTICIPANT_BINDING#1#helper')).toBeUndefined()
    })

    it('rejects unapproved subscription placements and keeps the explicit Claude API-key mode', async () => {
        vi.stubEnv('ENVIRONMENT', 'local')
        vi.stubEnv('STAGE', 'Shelby-local')
        vi.stubEnv('AGENT_NATIVE_SANDBOX_RUNNER_ID', 'other-runner')
        const denied = setup({
            claude: true,
            mode: 'customer-sign-in',
        })
        expect(await denied.service.apply(meta as never, intent as never)).toMatchObject({
            status: 'waiting',
            reason: 'CONVERSATION_AUTH_MODE_UNAVAILABLE',
        })
        expect(denied.request).not.toHaveBeenCalled()
        const explicit = setup({
            claude: true,
            mode: 'customer-api-key',
        })
        expect(await explicit.service.apply(meta as never, intent as never)).toEqual({ status: 'delivered' })
        const launch = explicit.request.mock.calls.find(([, payload]) => payload.kind === 'launch')
        expect(launch?.[1].request).toMatchObject({ authMode: 'customer-api-key' })
        expect(launch?.[1].request).not.toHaveProperty('profileScope')
    })
    it('commits a negotiated customer custom binding without inventing a model identity', async () => {
        const {
            service,
            request,
            rows,
            reconnect,
        } = setup({ custom: 'negotiated' })
        await expect(service.apply(meta as never, intent as never)).resolves.toEqual({ status: 'delivered' })
        const binding = rows.get('PARTICIPANT_BINDING#1#helper')
        expect(binding).toMatchObject({
            customProtocolVersion: 1,
            supportedOperations: ['prompt'],
        })
        expect(binding).not.toHaveProperty('modelId')
        expect(binding).not.toHaveProperty('modelClass')
        expect(request.mock.calls.map(([, payload]) => payload.kind)).toEqual(['launch', 'inspect', 'bind'])
        expect(reconnect).toHaveBeenCalledOnce()
    })

    it('retains the custom adapter model ID without deriving a trusted tier', async () => {
        const {
            service,
            rows,
        } = setup({
            custom: 'negotiated',
            customModelId: 'gpt-6.2-sol',
        })
        expect(await service.apply(meta as never, intent as never)).toEqual({ status: 'delivered' })
        const binding = rows.get('PARTICIPANT_BINDING#1#helper')
        expect(binding).toMatchObject({
            customProtocolVersion: 1,
            modelId: 'gpt-6.2-sol',
        })
        expect(binding).not.toHaveProperty('modelClass')
    })

    it('stops a tier-constrained custom launch even when its adapter claims a matching model', async () => {
        const {
            service,
            request,
            rows,
            reconnect,
        } = setup({
            custom: 'negotiated',
            customModelId: 'gpt-6.2-sol',
            takeover: true,
        })
        expect(await service.apply(meta as never, {
            ...takeoverIntent,
            takeoverLaunch: {
                ...takeoverIntent.takeoverLaunch,
                eligibleTierIds: ['sol'],
            },
        } as never)).toEqual({
            status: 'waiting',
            reason: 'CONVERSATION_TAKEOVER_TIER_INELIGIBLE',
        })
        expect(request.mock.calls.map(([, payload]) => payload.kind)).toEqual(['launch', 'inspect', 'stop'])
        expect(rows.has('PARTICIPANT_BINDING#1#helper')).toBe(false)
        expect(reconnect).not.toHaveBeenCalled()
    })

    it('rejects a hosted advertisement for a custom harness before provisioning', async () => {
        const {
            service,
            request,
        } = setup({
            custom: 'negotiated',
            hosted: true,
        })
        await expect(service.apply(meta as never, intent as never)).resolves.toMatchObject({
            status: 'waiting',
            reason: 'CONVERSATION_RUNNER_PROFILE_UNAVAILABLE',
        })
        expect(request).not.toHaveBeenCalled()
    })

    it.each(['missing', 'unversioned'] as const)('does not announce a custom participant with a %s handshake', async custom => {
        const {
            service,
            request,
            rows,
            reconnect,
        } = setup({ custom })
        await expect(service.apply(meta as never, intent as never)).resolves.toMatchObject({
            status: 'unknown',
            reason: 'CONVERSATION_NATIVE_BINDING_PENDING',
        })
        expect(rows.has('PARTICIPANT_BINDING#1#helper')).toBe(false)
        expect(request.mock.calls.map(([, payload]) => payload.kind)).not.toContain('bind')
        expect(reconnect).not.toHaveBeenCalled()
    })


    it('requires the saved authentication mode to match the launch picker precondition', async () => {
        const {
            service,
            request,
        } = setup({ expectedAuthMode: 'customer-sign-in' })

        expect(await service.apply(meta as never, intent as never)).toEqual({
            status: 'waiting',
            reason: 'CONVERSATION_AUTH_MODE_CHANGED',
        })
        expect(request).not.toHaveBeenCalled()
    })


    it('launches a human-selected customer file resource by ID and revision only', async () => {
        const grant = {
            resourceId: 'project',
            revision: 'v1',
            access: 'read-only',
        } as const
        const {
            service,
            request,
        } = setup({ fileGrants: [grant] })

        expect(await service.apply(meta as never, intent as never)).toMatchObject({ status: 'delivered' })
        expect(request.mock.calls[0][1].request.grants).toEqual([grant])
    })

    it('keeps bound file grants until the scoped runner proves stop', async () => {
        const grant = {
            resourceId: 'project',
            revision: 'v1',
            access: 'read-only',
        } as const
        const {
            service,
            rows,
            request,
        } = setup({ fileGrants: [grant] })
        const key = 'PARTICIPANT_BINDING#1#helper'
        expect(await service.apply(meta as never, intent as never)).toMatchObject({ status: 'delivered' })
        expect(rows.get(key)).toMatchObject({ fileGrants: [grant] })
        request.mockResolvedValueOnce({
            ok: false,
            code: 'engine-failure',
        } as never)
        expect(await service.stopInstance(scope, false)).toMatchObject({ status: 'unknown' })
        expect(rows.get(key)).toMatchObject({ fileGrants: [grant] })

        expect(await service.stopInstance(scope, false)).toMatchObject({ status: 'delivered' })
        expect(rows.has(key)).toBe(false)
        expect(rows.has('RUNNER_STOP#1#helper')).toBe(true)
    })

    it('cannot restore a bound grant from a ready reply received before the confirmed stop', async () => {
        const grant = {
            resourceId: 'project',
            revision: 'v1',
            access: 'read-only',
        } as const
        const {
            service,
            rows,
            hooks,
            reconnect,
        } = setup({ fileGrants: [grant] })
        hooks.beforeBind = async () => void expect(await service.stopInstance(scope, false)).toMatchObject({ status: 'delivered' })

        expect(await service.apply(meta as never, intent as never)).toEqual({
            status: 'waiting',
            reason: 'CONVERSATION_RUNNER_INSTANCE_STOPPED',
        })
        expect(rows.has('PARTICIPANT_BINDING#1#helper')).toBe(false)
        expect(reconnect).not.toHaveBeenCalled()
    })

    it('refuses stale, overbroad, hosted and parent-unbound resource selections before launch', async () => {
        const grant = {
            resourceId: 'project',
            revision: 'v1',
            access: 'read-only',
        } as const
        const denials = [
            { fileGrants: [{
                ...grant,
                revision: 'old',
            }] },
            { fileGrants: [{
                ...grant,
                access: 'read-write' as const,
            }] },
            {
                fileGrants: [grant],
                hosted: true,
            },
            {
                fileGrants: [grant],
                parentParticipantId: 'other-helper',
            },
            {
                fileGrants: [grant],
                defaultSelection: true,
            },
        ]

        for (const configuration of denials) {
            const {
                service,
                request,
            } = setup(configuration)

            expect(await service.apply(meta as never, intent as never)).toEqual({
                status: 'waiting',
                reason: configuration.parentParticipantId ? 'CONVERSATION_FILE_GRANT_PARENT_REQUIRED' : 'CONVERSATION_FILE_GRANT_UNAVAILABLE',
            })
            expect(request).not.toHaveBeenCalled()
        }
    })

    it('stops the scoped instance if the runner returns a different auth mode', async () => {
        const {
            service,
            request,
            reconnect,
        } = setup({ mismatchedAuth: true })
        await expect(service.apply(meta as never, intent as never)).resolves.toEqual({
            status: 'waiting',
            reason: 'CONVERSATION_NATIVE_AUTHENTICATION_MISMATCH',
        })
        expect(request.mock.calls.map(([, payload]) => payload.kind)).toEqual(['launch', 'stop'])
        expect(reconnect).not.toHaveBeenCalled()
    })

    it('blocks external Lixpi metering even when a stale runner advertises it', async () => {
        const {
            service,
            commit,
            request,
        } = setup({ mode: 'lixpi-metered' })
        await expect(service.apply(meta as never, intent as never)).resolves.toEqual({
            status: 'waiting',
            reason: 'CONVERSATION_NATIVE_METERING_UNAVAILABLE',
        })
        expect(request).not.toHaveBeenCalled()
        expect(commit).not.toHaveBeenCalled()
    })

    it('checks auth mode before reserving or opening a runner', async () => {
        const {
            service,
            commit,
            request,
        } = setup({ mode: 'customer-sign-in' })
        await expect(service.apply(meta as never, intent as never)).resolves.toEqual({
            status: 'waiting',
            reason: 'CONVERSATION_AUTH_MODE_UNAVAILABLE',
        })
        expect(request).not.toHaveBeenCalled()
        expect(commit).not.toHaveBeenCalled()
    })

    it('pins launch deadline and billing identity across redelivery and stores the verified tier', async () => {
        const {
            service,
            request,
            rows,
            reconnect,
        } = setup()
        await expect(service.apply(meta as never, intent as never)).resolves.toEqual({ status: 'delivered' })
        await expect(service.apply(meta as never, intent as never)).resolves.toEqual({ status: 'delivered' })
        const calls = request.mock.calls.map(([, payload]) => payload)
        expect(calls.map(call => call.kind)).toEqual(['launch', 'inspect', 'bind', 'launch', 'inspect', 'bind'])
        expect(calls[0].request).toEqual(calls[3].request)
        expect(calls[0].launchExpiresAt).toBe(calls[3].launchExpiresAt)
        expect(calls[0].request.authMode).toBe('customer-api-key')
        expect(calls[2].binding).toEqual({
            modelId: 'gpt-6.2-sol',
            supportedOperations: ['interrupt'],
        })
        expect(rows.get('PARTICIPANT_BINDING#1#helper')).toMatchObject({
            instanceId: instanceFor(calls[0].request),
            modelClass: 'sol',
        })
        expect(reconnect).toHaveBeenCalledTimes(2)
    })

    it('stores the reasoning effort attested by the native runner', async () => {
        const {
            service,
            request,
            rows,
        } = setup({ reasoningEffort: 'high' })
        await expect(service.apply(meta as never, intent as never)).resolves.toEqual({ status: 'delivered' })
        expect(request.mock.calls.find(([, payload]) => payload.kind === 'bind')?.[1].binding).toMatchObject({
            reasoningEffort: 'high',
        })
        expect(rows.get('PARTICIPANT_BINDING#1#helper')).toMatchObject({ reasoningEffort: 'high' })
    })

    it.each([' ', 'é'.repeat(129)])('keeps malformed native effort out of the binding', async reasoningEffort => {
        const {
            service,
            request,
            rows,
        } = setup({ reasoningEffort })
        await expect(service.apply(meta as never, intent as never)).resolves.toMatchObject({
            reason: 'CONVERSATION_NATIVE_BINDING_PENDING',
        })
        expect(request.mock.calls.some(([, payload]) => payload.kind === 'bind')).toBe(false)
        expect(rows.has('PARTICIPANT_BINDING#1#helper')).toBe(false)
    })

    it('uses the saved placement when it identifies one eligible profile', async () => {
        const {
            service,
            request,
        } = setup({ defaultSelection: true })
        await expect(service.apply(meta as never, intent as never)).resolves.toEqual({ status: 'delivered' })
        expect(request.mock.calls[0][1].request).toMatchObject({ profileId: 'default' })
    })

    it('requires a selected profile when more than one candidate qualifies', async () => {
        const {
            service,
            request,
            commit,
        } = setup({
            defaultSelection: true,
            secondCandidate: true,
        })
        await expect(service.apply(meta as never, intent as never)).resolves.toEqual({
            status: 'waiting',
            reason: 'CONVERSATION_RUNNER_PROFILE_SELECTION_REQUIRED',
        })
        expect(request).not.toHaveBeenCalled()
        expect(commit).not.toHaveBeenCalled()
    })

    it('retries admission when profile preferences change after profile selection', async () => {
        const {
            service,
            request,
            rows,
        } = setup({ preferencesChangeAtReservation: true })

        await expect(service.apply(meta as never, intent as never)).resolves.toEqual({
            status: 'unknown',
            reason: 'CONVERSATION_LAUNCH_RESERVATION_RETRY',
        })
        expect(request).not.toHaveBeenCalled()
        expect([...rows.keys()].filter(key => key.startsWith('RUNNER_LAUNCH#'))).toHaveLength(0)
    })

    it('queues an enrolled hosted runner while its inventory is offline', async () => {
        const {
            service,
            request,
            commit,
        } = setup({
            hosted: true,
            offline: true,
        })
        await expect(service.apply(meta as never, intent as never)).resolves.toEqual({
            status: 'waiting',
            reason: 'CONVERSATION_HOSTED_RUNNER_CAPACITY_UNAVAILABLE',
        })
        expect(request).not.toHaveBeenCalled()
        expect(commit).not.toHaveBeenCalled()
    })

    it('honors a scoped stop even when clear lands between reservation and the first launch request', async () => {
        const {
            service,
            request,
            reconnect,
            clear,
            hooks,
        } = setup()
        hooks.reserve = async () => {
            clear()
            await expect(service.stopInstance(scope, true)).resolves.toEqual({ status: 'delivered' })
        }
        await expect(service.apply(meta as never, intent as never)).resolves.toEqual({
            status: 'waiting',
            reason: 'CONVERSATION_LAUNCH_SCOPE_CLOSED',
        })
        const calls = request.mock.calls.map(([, payload]) => payload)
        expect(calls.map(call => call.kind)).toEqual(['stop', 'stop'])
        expect(calls[0]).toEqual(calls[1])
        expect(calls[0]).toMatchObject({
            clearState: true,
            cancellation: {
                launchExpiresAt: expect.any(Number),
                launchRequestId: expect.any(String),
            },
        })
        expect(reconnect).not.toHaveBeenCalled()
    })

    it('compensates a late successful launch after clear without recreating the binding', async () => {
        const {
            service,
            request,
            reconnect,
            clear,
            rows,
            hooks,
        } = setup()
        const entered = Promise.withResolvers<void>()
        const late = Promise.withResolvers<void>()
        hooks.launch = async () => {
            entered.resolve()
            await late.promise
        }
        const pending = service.apply(meta as never, intent as never)
        await entered.promise
        clear()
        await expect(service.stopInstance(scope, true)).resolves.toEqual({ status: 'delivered' })
        late.resolve()
        await expect(pending).resolves.toEqual({
            status: 'waiting',
            reason: 'CONVERSATION_LAUNCH_SCOPE_CLOSED',
        })
        const [launch, stop, compensation] = request.mock.calls.map(([, payload]) => payload)
        expect([launch.kind, stop.kind, compensation.kind]).toEqual(['launch', 'stop', 'stop'])
        expect(compensation).toEqual(stop)
        expect(stop.target.instanceId).toBe(instanceFor(launch.request))
        expect(stop.cancellation.launchExpiresAt).toBe(launch.launchExpiresAt)
        expect(rows.has('PARTICIPANT_BINDING#1#helper')).toBe(false)
        expect(reconnect).not.toHaveBeenCalled()
    })

    it('reserves the exact takeover grant and stops an ineligible verified native tier before binding', async () => {
        const {
            service,
            request,
            rows,
            reconnect,
        } = setup({ takeover: true })
        await expect(service.apply(meta as never, takeoverIntent as never)).resolves.toEqual({
            status: 'waiting',
            reason: 'CONVERSATION_TAKEOVER_TIER_INELIGIBLE',
        })
        expect(request.mock.calls.map(([, payload]) => payload.kind)).toEqual(['launch', 'inspect', 'stop'])
        expect(rows.get('RUNNER_LAUNCH#1#helper')).toMatchObject({ grantId: 'takeover-grant' })
        expect([...rows.keys()].filter(key => key.startsWith('LAUNCH_ALLOWANCE#'))).toHaveLength(1)
        expect([...rows.keys()].filter(key => key.startsWith('HELPER_LAUNCHES#'))).toHaveLength(0)
        expect(reconnect).not.toHaveBeenCalled()
    })

    it('stops an unbound takeover when its expected lead changes during launch', async () => {
        const {
            service,
            request,
            reconnect,
            rows,
            hooks,
        } = setup({ takeover: true })
        hooks.launch = async () => void rows.set('META', {
            ...meta,
            revision: 2,
            leadRevision: 1,
            leadParticipantId: 'another-lead',
        })
        await expect(service.apply(meta as never, takeoverIntent as never)).resolves.toEqual({
            status: 'waiting',
            reason: 'CONVERSATION_LAUNCH_SCOPE_CLOSED',
        })
        expect(request.mock.calls.map(([, payload]) => payload.kind)).toEqual(['launch', 'stop'])
        expect(reconnect).not.toHaveBeenCalled()
    })
})

// =============================================================================
// HELPERS THAT AGENTS LAUNCH
// =============================================================================

const authorized = (...runnerIds: string[]): AgentHelperLaunchPolicy => ({
    authorizedProfiles: runnerIds.map(
        runnerId => ({
            runnerId,
            profileId: 'default',
        }),
    ),
})
const helperLaunchesKey = 'HELPER_LAUNCHES#1'
const runnerSubject = (runnerId: string): string => `conversation.runner.${Buffer.from(runnerId).toString('hex')}.control`

describe('agent runner lifecycle — helper launch policy', () => {
    it('launches an agent-requested helper on a profile the person authorized and counts it for the team', async () => {
        const {
            service,
            request,
            rows,
            reconnect,
        } = setup({
            agentActor: true,
            helperLaunch: authorized('runner'),
        })

        expect(await service.apply(meta as never, intent as never)).toEqual({ status: 'delivered' })
        expect(request.mock.calls.map(([, payload]) => payload.kind)).toEqual(['launch', 'inspect', 'bind'])
        expect(rows.get('RUNNER_LAUNCH#1#helper')).toMatchObject({ teamLaunch: true })
        expect(rows.get('RUNNER_LAUNCH#1#helper')).not.toHaveProperty('grantId')
        expect(rows.get(helperLaunchesKey)).toEqual({ revision: 1 })
        expect(reconnect).toHaveBeenCalledOnce()
    })

    it('refuses an agent launch when the person authorized no profile and saved no session grant', async () => {
        const {
            service,
            request,
            commit,
        } = setup({ agentActor: true })

        expect(await service.apply(meta as never, intent as never)).toEqual({
            status: 'waiting',
            reason: 'CONVERSATION_HELPER_LAUNCH_GRANT_REQUIRED',
        })
        expect(request).not.toHaveBeenCalled()
        expect(commit).not.toHaveBeenCalled()
    })

    it('refuses a named profile outside the authorized set', async () => {
        const {
            service,
            request,
        } = setup({
            agentActor: true,
            helperLaunch: authorized('runner-two'),
        })

        expect(await service.apply(meta as never, intent as never)).toEqual({
            status: 'waiting',
            reason: 'CONVERSATION_HELPER_LAUNCH_GRANT_REQUIRED',
        })
        expect(request).not.toHaveBeenCalled()
    })

    it('chooses among authorized profiles by free capacity when the agent names none', async () => {
        const {
            service,
            request,
            rows,
        } = setup({
            agentActor: true,
            defaultSelection: true,
            roomierSecondRunner: true,
            helperLaunch: authorized('runner', 'runner-two'),
        })

        expect(await service.apply(meta as never, intent as never)).toEqual({ status: 'delivered' })
        expect(request.mock.calls[0]?.[0]).toBe(runnerSubject('runner-two'))
        expect(rows.get('RUNNER_LAUNCH#1#helper')).toMatchObject({
            runnerId: 'runner-two',
            teamLaunch: true,
        })
    })

    it('keeps counting without a limit and stops new launches once a limit is reached', async () => {
        const unlimited = setup({
            agentActor: true,
            helperLaunch: authorized('runner'),
        })
        unlimited.rows.set(helperLaunchesKey, { revision: 50 })

        expect(await unlimited.service.apply(meta as never, intent as never)).toEqual({ status: 'delivered' })
        expect(unlimited.rows.get(helperLaunchesKey)).toEqual({ revision: 51 })

        const limited = setup({
            agentActor: true,
            helperLaunch: {
                ...authorized('runner'),
                maxLaunches: 2,
            },
        })
        limited.rows.set(helperLaunchesKey, { revision: 2 })

        expect(await limited.service.apply(meta as never, intent as never)).toEqual({
            status: 'waiting',
            reason: 'CONVERSATION_HELPER_LAUNCH_LIMIT_REACHED',
        })
        expect(limited.request).not.toHaveBeenCalled()
        expect(limited.rows.has('RUNNER_LAUNCH#1#helper')).toBe(false)
    })

    it('enforces the depth limit across every level of the spawn tree', async () => {
        const tooDeep = setup({
            agentActor: true,
            spawnChain: ['mid'],
            helperLaunch: {
                ...authorized('runner'),
                maxDepth: 1,
            },
        })

        expect(await tooDeep.service.apply(meta as never, intent as never)).toEqual({
            status: 'waiting',
            reason: 'CONVERSATION_HELPER_DEPTH_EXCEEDED',
        })
        expect(tooDeep.request).not.toHaveBeenCalled()
        expect(tooDeep.commit).not.toHaveBeenCalled()

        const allowed = setup({
            agentActor: true,
            spawnChain: ['mid'],
            helperLaunch: {
                ...authorized('runner'),
                maxDepth: 2,
            },
        })
        expect(await allowed.service.apply(meta as never, intent as never)).toEqual({ status: 'delivered' })

        const unlimited = setup({
            agentActor: true,
            spawnChain: ['third', 'second', 'first'],
            helperLaunch: authorized('runner'),
        })
        expect(await unlimited.service.apply(meta as never, intent as never)).toEqual({ status: 'delivered' })
    })

    it('stops a helper whose verified model falls outside the task tier band before binding', async () => {
        const outside = setup({
            agentActor: true,
            helperLaunch: authorized('runner'),
            tierBand: {
                minTierId: 'luna',
                maxTierId: 'terra',
            },
        })

        expect(await outside.service.apply(meta as never, intent as never)).toEqual({
            status: 'waiting',
            reason: 'CONVERSATION_HELPER_TIER_INELIGIBLE',
        })
        expect(outside.request.mock.calls.map(([, payload]) => payload.kind)).toEqual(['launch', 'inspect', 'stop'])
        expect(outside.rows.has('PARTICIPANT_BINDING#1#helper')).toBe(false)
        expect(outside.reconnect).not.toHaveBeenCalled()

        const inside = setup({
            agentActor: true,
            helperLaunch: authorized('runner'),
            tierBand: {
                minTierId: 'sol',
                maxTierId: 'astra',
            },
        })
        expect(await inside.service.apply(meta as never, intent as never)).toEqual({ status: 'delivered' })
    })
})

describe('agent runner lifecycle — session-scoped launch grants', () => {
    it('spends both the grant allowance and the shared team count', async () => {
        const {
            service,
            rows,
        } = setup({
            agentActor: true,
            delegateGrant: {},
        })

        expect(await service.apply(meta as never, intent as never)).toEqual({ status: 'delivered' })
        expect(rows.get('RUNNER_LAUNCH#1#helper')).toMatchObject({ grantId: 'delegate-grant' })
        expect([...rows.keys()].filter(key => key.startsWith('LAUNCH_ALLOWANCE#'))).toHaveLength(1)
        expect(rows.get(helperLaunchesKey)).toEqual({ revision: 1 })
    })

    it('does not let a grant for another parent authorize this agent', async () => {
        const {
            service,
            request,
        } = setup({
            agentActor: true,
            delegateGrant: { parentParticipantId: 'someone-else' },
        })

        expect(await service.apply(meta as never, intent as never)).toEqual({
            status: 'waiting',
            reason: 'CONVERSATION_HELPER_LAUNCH_GRANT_REQUIRED',
        })
        expect(request).not.toHaveBeenCalled()
    })

    it('keeps a reservation made under a grant bound to that grant after the account policy changes', async () => {
        const {
            service,
            options,
        } = setup({
            agentActor: true,
            delegateGrant: {},
        })

        expect(await service.apply(meta as never, intent as never)).toEqual({ status: 'delivered' })
        options.launchGrants = []
        options.helperLaunch = authorized('runner')

        expect(await service.apply(meta as never, intent as never)).toEqual({
            status: 'waiting',
            reason: 'CONVERSATION_HELPER_LAUNCH_GRANT_REQUIRED',
        })
    })

    it('never gives an agent-requested Claude helper the person\'s subscription sign-in', async () => {
        vi.stubEnv('ENVIRONMENT', 'local')
        vi.stubEnv('STAGE', 'Shelby-local')
        vi.stubEnv('AGENT_NATIVE_SANDBOX_RUNNER_ID', 'runner')
        const {
            service,
            request,
        } = setup({
            agentActor: true,
            claude: true,
            mode: 'customer-sign-in',
            helperLaunch: authorized('runner'),
        })

        expect(await service.apply(meta as never, intent as never)).toEqual({
            status: 'waiting',
            reason: 'CONVERSATION_AUTH_MODE_UNAVAILABLE',
        })
        expect(request).not.toHaveBeenCalled()
    })
})
