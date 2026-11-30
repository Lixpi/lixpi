import {
    type AgentModelConfigurationProfile,
} from './agent-model-configuration.ts'

// Each model profile is its own revisioned record, so an account can keep any
// number of them. The account default is a separate revisioned pointer.
// Sessions follow the default until the owner selects another profile.
export const ACCOUNT_MODEL_PROFILE_PAGE_SIZE = 25
export const ACCOUNT_MODEL_PROFILE_MAX_PAGE_SIZE = 100

export type AccountModelProfileDraft = Omit<AgentModelConfigurationProfile, 'id'>

export type AccountModelProfile = {
    profile: AgentModelConfigurationProfile
    revision: number
    createdAt: number
    updatedAt: number
}

export type AccountModelProfileDefault = {
    profileId: string
    revision: number
}

export type AccountModelProfilesPage = {
    default: AccountModelProfileDefault
    profiles: AccountModelProfile[]
    catalogRevision?: number
    cursor?: string
}

export type AccountModelProfileResult = {
    default: AccountModelProfileDefault
    profile: AccountModelProfile
}

export type AccountModelProfileDefaultResult = {
    default: AccountModelProfileDefault
}

export type AccountModelProfileListRequest = {
    cursor?: string
    limit?: number
}

export type AccountModelProfileGetRequest = {
    profileId: string
}

export type AccountModelProfileCreateRequest = {
    profile: AccountModelProfileDraft
}

export type AccountModelProfileUpdateRequest = {
    profile: AgentModelConfigurationProfile
    baseRevision: number
}

export type AccountModelProfileDeleteRequest = {
    profileId: string
    baseRevision: number
}

// `baseRevision` is the revision of the default pointer, not of the profile.
export type AccountModelProfileSetDefaultRequest = {
    profileId: string
    baseRevision: number
}

export const ACCOUNT_MODEL_PROFILE_ERRORS = [
    'ACCOUNT_MODEL_PROFILE_INVALID',
    'ACCOUNT_MODEL_PROFILE_COMPLEXITY_INVALID',
    'ACCOUNT_MODEL_PROFILE_NOT_FOUND',
    'ACCOUNT_MODEL_PROFILE_STALE',
    'ACCOUNT_MODEL_PROFILE_DEFAULT_STALE',
    'ACCOUNT_MODEL_PROFILE_IS_DEFAULT',
    'ACCOUNT_MODEL_PROFILE_NAME_TAKEN',
    'ACCOUNT_MODEL_PROFILE_CURSOR_INVALID',
    'ACCOUNT_RUNNER_ENROLLMENT_UNAVAILABLE',
    'ACCOUNT_RUNNER_PROFILE_UNAVAILABLE',
] as const

export type AccountModelProfileError = typeof ACCOUNT_MODEL_PROFILE_ERRORS[number]

export const isAccountModelProfileError = (value: unknown): value is AccountModelProfileError => ACCOUNT_MODEL_PROFILE_ERRORS.some(
    code => code === value,
)
