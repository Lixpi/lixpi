import {
    afterEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    localAgentModelId,
    resolveAccountAgentOrchestration,
    type AccountAgentOrchestration,
    type AccountPreferencesUpdate,
    type AgentOrchestrationParticipantScope,
} from '@lixpi/constants'
import {
    configureAccountOrchestrationOptions,
    getAgentRunnerCustomerId,
    readAccountConversationLocalModels,
    readAccountOrchestrationOptions,
    readAccountWorkspaceAgentInventory,
    readConnectedLeadChoices,
    validateAccountOrchestrationUpdate,
} from './account-orchestration-options.ts'
import { AccountRequestContext } from './account-request-context.ts'
import { parseAccountPreferences } from './account-preferences.ts'
import { RunnerAccountIdentity } from './runner-account-identity.ts'
import User from '../models/user.ts'

const scope: AgentOrchestrationParticipantScope = {
    kind: 'participant',
    organizationId: 'organization',
    workspaceId: 'workspace',
    conversationAssetId: 'conversation',
    participantId: 'assistant',
    sessionGeneration: 3,
}
const profile = {
    runnerId: 'runner-1',
    profileId: 'profile-1',
    location: 'customer' as const,
}
const grant = {
    organizationId: scope.organizationId,
    workspaceId: scope.workspaceId,
    conversationAssetId: scope.conversationAssetId,
    sessionGeneration: scope.sessionGeneration,
    parentParticipantId: scope.participantId,
    runnerId: profile.runnerId,
    profileId: profile.profileId,
    purpose: 'takeover' as const,
    maxLaunches: 2,
    grantId: 'grant-1',
}
const defaults = {
    placement: 'customer' as const,
    authMode: 'customer-api-key' as const,
}
const update = (
    changes: Partial<NonNullable<AccountPreferencesUpdate['orchestration']>>,
): NonNullable<AccountPreferencesUpdate['orchestration']> => ({
    baseRevision: 0,
    defaults,
    overrides: [],
    launchGrants: [],
    ...changes,
})
const identityKey = 'authenticated-issuer-and-subject'
const ports = () => {
    const listProfiles = vi.fn(async () => [profile])
    const listTiers = vi.fn(async () => [{
        id: 'terra',
        label: 'Terra',
    }, {
        id: 'unknown',
        label: 'Unavailable',
    }])
    const authorizeParticipant = vi.fn(async () => true)
    configureAccountOrchestrationOptions({
        listProfiles,
        listTiers,
        authorizeParticipant,
    })

    return {
        listProfiles,
        listTiers,
        authorizeParticipant,
    }
}

afterEach(() => vi.restoreAllMocks())

describe('Agent orchestration preferences', () => {
    it('lists conversation local models only for the verified account', async () => {
        const revision = 'a'.repeat(64)
        const models = [{
            modelId: localAgentModelId('runner', 'reasoning'),
            title: 'Local reasoning',
            route: `local-${revision.slice(0, 48)}`,
            revision,
            contextWindow: 32000,
            maxCompletionTokens: 4000,
            supportsImages: false,
        }]
        const listLocalModels = vi.fn(async () => models)
        configureAccountOrchestrationOptions({
            listProfiles: async () => [],
            listTiers: async () => [],
            authorizeParticipant: async () => false,
            listLocalModels,
        })
        const assertActive = vi.fn()
        const current = vi.spyOn(AccountRequestContext, 'current').mockReturnValue({
            account: {
                identityKey,
                subject: 'user',
            },
            assertActive,
        } as never)

        await expect(readAccountConversationLocalModels()).resolves.toEqual(models)
        expect(listLocalModels).toHaveBeenCalledExactlyOnceWith(getAgentRunnerCustomerId(identityKey))
        expect(assertActive).toHaveBeenCalledOnce()

        current.mockReturnValue(undefined)
        await expect(readAccountConversationLocalModels()).resolves.toEqual([])
        expect(listLocalModels).toHaveBeenCalledOnce()
    })

    it('uses the verified standalone account for runner inventory and does not resolve another user’s profiles', async () => {
        const { listProfiles } = ports()
        const inventory = vi.fn(async () => [])
        configureAccountOrchestrationOptions({
            listProfiles,
            listTiers: async () => [],
            authorizeParticipant: async () => false,
            readWorkspaceAgentInventory: inventory,
        })

        await RunnerAccountIdentity.run({
            subject: 'user',
            identityKey,
        }, async () => {
            await expect(readAccountOrchestrationOptions('user')).resolves.toMatchObject({ profiles: [profile] })
            await readAccountWorkspaceAgentInventory()
            await expect(readAccountOrchestrationOptions('another-user')).resolves.toMatchObject({ profiles: [] })
        })

        expect(listProfiles).toHaveBeenCalledExactlyOnceWith(getAgentRunnerCustomerId(identityKey))
        expect(inventory).toHaveBeenCalledExactlyOnceWith(identityKey)
    })

    it('offers the connected account profile on its own runner under the configured sign-in policy', async () => {
        const live = {
            ...profile,
            harness: 'codex' as const,
            owner: 'customer' as const,
            authModes: ['customer-sign-in' as const, 'customer-api-key' as const],
            codexSettingsSignIn: true as const,
        }
        const inventory = vi.fn(async () => [{
            harness: 'codex' as const,
            connection: 'connected' as 'connected' | 'disconnected',
            runnerAvailability: 'busy' as const,
        }])
        configureAccountOrchestrationOptions({
            listProfiles: async () => [profile],
            listLiveProfiles: async () => [
                {
                    ...live,
                    runnerId: 'different-runner',
                },
                {
                    ...live,
                    profileId: 'different-account',
                    codexSettingsSignIn: undefined,
                },
                live,
            ],
            listTiers: async () => [],
            authorizeParticipant: async () => false,
            workspaceAgentRunnerId: profile.runnerId,
            readWorkspaceAgentInventory: inventory,
        })
        vi.spyOn(AccountRequestContext, 'current').mockReturnValue({
            account: {
                identityKey,
                subject: 'user',
            },
            assertActive: vi.fn(),
        } as never)
        const user = vi.spyOn(User, 'get').mockResolvedValue({
            preferences: {
                orchestration: {
                    defaults: { authMode: 'customer-sign-in' },
                    overrides: [],
                },
            },
        } as never)

        await expect(readConnectedLeadChoices(scope, 'user', 'codex')).resolves.toEqual([{
            ...profile,
            harness: 'codex',
            authMode: 'customer-sign-in',
        }])

        user.mockResolvedValue({
            preferences: {
                orchestration: {
                    defaults,
                    overrides: [],
                },
            },
        } as never)
        await expect(readConnectedLeadChoices(scope, 'user', 'codex')).resolves.toEqual([])
        inventory.mockResolvedValue([{
            harness: 'codex',
            connection: 'disconnected',
            runnerAvailability: 'busy',
        }])
        await expect(readConnectedLeadChoices(scope, 'user', 'codex')).resolves.toEqual([])
    })

    it('resolves account, profile and exact participant generation in order', () => {
        const settings: AccountAgentOrchestration = {
            revision: 1,
            defaults,
            launchGrants: [],
            overrides: [
                {
                    scope: {
                        kind: 'profile',
                        runnerId: profile.runnerId,
                        profileId: profile.profileId,
                    },
                    preferences: { authMode: 'customer-sign-in' },
                },
                {
                    scope,
                    preferences: { authMode: 'lixpi-metered' },
                },
            ],
        }

        expect(resolveAccountAgentOrchestration(undefined, scope)).toEqual({})
        expect(resolveAccountAgentOrchestration(settings, {
            ...profile,
            ...scope,
        })).toEqual({
            placement: 'customer',
            authMode: 'lixpi-metered',
        })
        expect(resolveAccountAgentOrchestration(settings, {
            ...profile,
            ...scope,
            sessionGeneration: 4,
        })).toEqual({
            placement: 'customer',
            authMode: 'customer-sign-in',
        })
    })

    it('parses a scoped helper grant and rejects unknown fields or a repeated launch scope', () => {
        const item = update({ launchGrants: [grant] })
        expect(parseAccountPreferences({ orchestration: item })).toEqual({ orchestration: item })
        expect(() => parseAccountPreferences({ orchestration: {
            ...item,
            launchGrants: [{
                ...grant,
                runnerSeed: 'credential',
            }],
        } })).toThrow('INVALID_ACCOUNT_PREFERENCES')
        expect(() => parseAccountPreferences({ orchestration: {
            ...item,
            launchGrants: [grant, {
                ...grant,
                grantId: 'grant-2',
            }],
        } })).toThrow('INVALID_ACCOUNT_PREFERENCES')
    })

    it('uses the verified account for available profiles and rechecks workspace write authority for a grant', async () => {
        const {
            listProfiles,
            authorizeParticipant,
        } = ports()
        vi.spyOn(AccountRequestContext, 'current').mockReturnValue({ account: {
            identityKey,
            subject: 'user',
        } } as never)

        expect(await readAccountOrchestrationOptions()).toEqual({
            enrollmentAvailable: true,
            profiles: [profile],
            tiers: [{
                id: 'terra',
                label: 'Terra',
            }],
        })
        expect(listProfiles).toHaveBeenCalledWith(getAgentRunnerCustomerId(identityKey))
        await validateAccountOrchestrationUpdate(update({ launchGrants: [grant] }), undefined, 'user')
        expect(authorizeParticipant).toHaveBeenCalledWith({
            scope,
            userId: 'user',
            write: true,
        })

        authorizeParticipant.mockResolvedValue(false)
        await expect(validateAccountOrchestrationUpdate(update({ launchGrants: [grant] }), undefined, 'user')).rejects.toThrow('ACCOUNT_PARTICIPANT_UNAVAILABLE')
    })

    it('rejects unrecognized new tiers and never invents enrollment without a verified account', async () => {
        const { listProfiles } = ports()
        vi.spyOn(AccountRequestContext, 'current').mockReturnValue(undefined)

        await expect(readAccountOrchestrationOptions()).resolves.toMatchObject({
            enrollmentAvailable: false,
            profiles: [],
        })
        expect(listProfiles).not.toHaveBeenCalled()
        await expect(validateAccountOrchestrationUpdate(update({ launchGrants: [grant] }), undefined, 'user')).rejects.toThrow('ACCOUNT_RUNNER_ENROLLMENT_UNAVAILABLE')
        await expect(validateAccountOrchestrationUpdate(update({
            defaults: { recovery: {
                graceMs: 4500,
                onLeadLoss: 'takeover',
                eligibleTierIds: ['unknown'],
            } },
        }), undefined, 'user')).rejects.toThrow('ACCOUNT_MODEL_TIER_UNAVAILABLE')
    })

    it('allows revoking a grant for an unavailable participant and rejects a stale replacement', async () => {
        const { authorizeParticipant } = ports()
        const previous = {
            revision: 2,
            defaults,
            overrides: [],
            launchGrants: [grant],
        }
        await expect(validateAccountOrchestrationUpdate(update({ baseRevision: 2 }), previous, 'user')).resolves.toBeUndefined()
        expect(authorizeParticipant).not.toHaveBeenCalled()
        await expect(validateAccountOrchestrationUpdate(update({
            baseRevision: 1,
            launchGrants: [grant],
        }), previous, 'user')).rejects.toThrow('ACCOUNT_ORCHESTRATION_PREFERENCES_STALE')
    })
})
