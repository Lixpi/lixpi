import {
    isAccountModelProfileError,
    LoadingStatus,
    NATS_SUBJECTS,
    type AccountModelProfileDefaultResult,
    type AccountModelProfileDraft,
    type AccountModelProfileListRequest,
    type AccountModelProfileResult,
    type AccountModelProfilesPage,
    type AccountPreferences,
    type AccountPreferencesUpdate,
    type AgentModelConfigurationProfile,
    type AgentOrchestrationOptions,
    type User,
} from '@lixpi/constants'

import {
    type UserStateStore,
} from '../stores/userStore.ts'

export type UserRequestClient = {
    request: (
        subject: string,
        payload: Record<string, unknown>,
    ) => Promise<unknown>
}

export type UserServiceConfig = {
    getToken: () => Promise<string | false>
    requestClient: UserRequestClient
    store: UserStateStore
    isSessionActive?: () => boolean
}

export type WebClientUserService = {
    getUser: () => Promise<void>
    refreshUser: () => Promise<void>
    updatePreferences: (preferences: AccountPreferencesUpdate) => Promise<void>
    getAgentOrchestrationOptions: () => Promise<AgentOrchestrationOptions>
    listModelProfiles: (request?: AccountModelProfileListRequest) => Promise<AccountModelProfilesPage>
    getModelProfile: (profileId: string) => Promise<AccountModelProfileResult>
    createModelProfile: (profile: AccountModelProfileDraft) => Promise<AccountModelProfileResult>
    updateModelProfile: (
        profile: AgentModelConfigurationProfile,
        baseRevision: number,
    ) => Promise<AccountModelProfileResult>
    deleteModelProfile: (
        profileId: string,
        baseRevision: number,
    ) => Promise<AccountModelProfileDefaultResult>
    setDefaultModelProfile: (
        profileId: string,
        defaultRevision: number,
    ) => Promise<AccountModelProfileDefaultResult>
}

const accountSetupConflict = 'ACCOUNT_SETUP_CONFLICT'

export class AccountSetupConflict extends Error {
    constructor() {
        super(accountSetupConflict)
    }
}

const orchestrationPreferenceErrors = new Set([
    'ACCOUNT_ORCHESTRATION_PREFERENCES_STALE',
    'ACCOUNT_RUNNER_ENROLLMENT_UNAVAILABLE',
    'ACCOUNT_RUNNER_PROFILE_UNAVAILABLE',
    'ACCOUNT_PARTICIPANT_UNAVAILABLE',
    'ACCOUNT_MODEL_TIER_UNAVAILABLE',
])

class UserService implements WebClientUserService {
    constructor(private readonly config: UserServiceConfig) {}

    async getUser(): Promise<void> {
        this.config.store.setMetaValues({ loadingStatus: LoadingStatus.loading })

        try {
            this.config.store.setDataValues(await this.readUser())
            this.config.store.setMetaValues({ loadingStatus: LoadingStatus.success })
        } catch (error) {
            console.error('Failed to load user:', error)
            this.config.store.resetStore()
            this.config.store.setMetaValues({ loadingStatus: LoadingStatus.error })

            throw error
        }
    }

    async refreshUser(): Promise<void> {
        const previous = this.config.store.getData()

        if (!previous.userId)
            return

        const user = await this.readUser()

        if (
            user.userId === previous.userId
            && this.config.store.getData() === previous
        )
            this.config.store.setDataValues(user)
    }

    async getAgentOrchestrationOptions(): Promise<AgentOrchestrationOptions> {
        const userId = this.config.store.getData('userId')
        const user = await this.readUser({ includeAgentOrchestrationOptions: true })

        if (
            !userId
            || user.userId !== userId
            || this.config.store.getData('userId') !== userId
        )
            throw new Error('CURRENT_USER_UNAVAILABLE')

        return (
            user.agentOrchestrationOptions ?? {
                enrollmentAvailable: false,
                profiles: [],
                tiers: [],
            }
        )
    }

    async updatePreferences(preferences: AccountPreferencesUpdate): Promise<void> {
        const userId = this.config.store.getData('userId')

        if (!userId)
            throw new Error('CURRENT_USER_UNAVAILABLE')

        const saved = await this.request(NATS_SUBJECTS.USER_SUBJECTS.UPDATE_PREFERENCES, { preferences })

        if (
            !saved
            || typeof saved !== 'object'
            || this.config.store.getData('userId') !== userId
        )
            throw new Error('ACCOUNT_PREFERENCES_UPDATE_FAILED')

        if ('error' in saved) {
            if (
                preferences.orchestration
                && typeof saved.error === 'string'
                && orchestrationPreferenceErrors.has(saved.error)
            )
                throw new Error(saved.error)

            throw new Error('ACCOUNT_PREFERENCES_UPDATE_FAILED')
        }

        const previous = this.config.store.getData('preferences')
        const {
            orchestration,
            ...independent
        } = saved as AccountPreferences
        this.config.store.setDataValues({
            preferences: {
                ...previous,
                ...independent,
                ...(orchestration
                    && orchestration.revision >= (previous?.orchestration?.revision ?? 0)
                    ? { orchestration }
                    : {}),
            },
        })
    }

    async listModelProfiles(request: AccountModelProfileListRequest = {}): Promise<AccountModelProfilesPage> {
        return await this.modelProfileRequest<AccountModelProfilesPage>(
            NATS_SUBJECTS.USER_SUBJECTS.LIST_MODEL_PROFILES,
            {
                ...(request.cursor !== undefined ? { cursor: request.cursor } : {}),
                ...(request.limit !== undefined ? { limit: request.limit } : {}),
            },
        )
    }

    async getModelProfile(profileId: string): Promise<AccountModelProfileResult> {
        return await this.modelProfileRequest<AccountModelProfileResult>(NATS_SUBJECTS.USER_SUBJECTS.GET_MODEL_PROFILE, { profileId })
    }

    async createModelProfile(profile: AccountModelProfileDraft): Promise<AccountModelProfileResult> {
        return await this.modelProfileRequest<AccountModelProfileResult>(NATS_SUBJECTS.USER_SUBJECTS.CREATE_MODEL_PROFILE, { profile })
    }

    async updateModelProfile(
        profile: AgentModelConfigurationProfile,
        baseRevision: number,
    ): Promise<AccountModelProfileResult> {
        return await this.modelProfileRequest<AccountModelProfileResult>(
            NATS_SUBJECTS.USER_SUBJECTS.UPDATE_MODEL_PROFILE,
            {
                profile,
                baseRevision,
            },
        )
    }

    async deleteModelProfile(
        profileId: string,
        baseRevision: number,
    ): Promise<AccountModelProfileDefaultResult> {
        return await this.modelProfileRequest<AccountModelProfileDefaultResult>(
            NATS_SUBJECTS.USER_SUBJECTS.DELETE_MODEL_PROFILE,
            {
                profileId,
                baseRevision,
            },
        )
    }

    async setDefaultModelProfile(
        profileId: string,
        defaultRevision: number,
    ): Promise<AccountModelProfileDefaultResult> {
        return await this.modelProfileRequest<AccountModelProfileDefaultResult>(
            NATS_SUBJECTS.USER_SUBJECTS.SET_DEFAULT_MODEL_PROFILE,
            {
                profileId,
                baseRevision: defaultRevision,
            },
        )
    }

    // A reply that arrives after the signed-in account changed belongs to the
    // previous account and is discarded. Only known profile errors pass through.
    private async modelProfileRequest<Reply>(
        subject: string,
        payload: Record<string, unknown>,
    ): Promise<Reply> {
        const userId = this.config.store.getData('userId')

        if (!userId)
            throw new Error('CURRENT_USER_UNAVAILABLE')

        const reply = await this.request(subject, payload)

        if (this.config.store.getData('userId') !== userId)
            throw new Error('CURRENT_USER_UNAVAILABLE')

        if (
            !reply
            || typeof reply !== 'object'
        )
            throw new Error('ACCOUNT_MODEL_PROFILE_REQUEST_FAILED')

        if ('error' in reply)
            throw new Error(isAccountModelProfileError(reply.error) ? reply.error : 'ACCOUNT_MODEL_PROFILE_REQUEST_FAILED')

        return reply as Reply
    }

    private async readUser(payload?: Record<string, unknown>): Promise<Partial<User>> {
        const reply = await this.request(NATS_SUBJECTS.USER_SUBJECTS.GET_USER, payload)

        if (
            reply
            && typeof reply === 'object'
            && 'error' in reply
            && reply.error === accountSetupConflict
        )
            throw new AccountSetupConflict()

        const user = reply as Partial<User> | undefined

        if (
            !user
            || typeof user !== 'object'
            || typeof user.userId !== 'string'
            || !user.userId
            || 'error' in user
        )
            throw new Error('CURRENT_USER_UNAVAILABLE')

        return user
    }

    private async request(
        subject: string,
        payload: Record<string, unknown> = {},
    ): Promise<unknown> {
        const token = await this.config.getToken()

        if (
            !token
            || this.config.isSessionActive?.() === false
        )
            throw new Error('ACCOUNT_ADMISSION_DENIED')

        const response = await this.config.requestClient.request(
            subject,
            {
                ...payload,
                token,
            },
        )

        if (this.config.isSessionActive?.() === false)
            throw new Error('ACCOUNT_ADMISSION_DENIED')

        return response
    }
}

export const createUserService = (config: UserServiceConfig): WebClientUserService => new UserService(config)
