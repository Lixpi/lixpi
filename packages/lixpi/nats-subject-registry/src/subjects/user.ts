import {
    getNatsSubjectPath,
    NATS_SUBJECTS,
} from '@lixpi/constants'
import {
    type EndpointContract,
} from '../types.ts'

const USER_SUBJECTS = NATS_SUBJECTS.USER_SUBJECTS

// Model profile requests share one queue so a single API replica handles each
// one, including the first request that imports an account's saved profiles.
const MODEL_PROFILE_QUEUE = 'userModelProfiles'

export const contracts = [
    {
        id: getNatsSubjectPath(subjects => subjects.USER_SUBJECTS.GET_USER),
        subject: USER_SUBJECTS.GET_USER,
        type: 'reply',
        payloadType: 'json',
        permissions: {
            pub: { allow: [USER_SUBJECTS.GET_USER] },
            sub: { allow: [] },
        },
    },
    {
        id: getNatsSubjectPath(subjects => subjects.USER_SUBJECTS.UPDATE_PREFERENCES),
        subject: USER_SUBJECTS.UPDATE_PREFERENCES,
        type: 'reply',
        payloadType: 'json',
        queue: 'userPreferenceWrites',
        permissions: {
            pub: { allow: [USER_SUBJECTS.UPDATE_PREFERENCES] },
            sub: { allow: [] },
        },
    },
    {
        id: getNatsSubjectPath(subjects => subjects.USER_SUBJECTS.LIST_MODEL_PROFILES),
        subject: USER_SUBJECTS.LIST_MODEL_PROFILES,
        type: 'reply',
        payloadType: 'json',
        queue: MODEL_PROFILE_QUEUE,
        permissions: {
            pub: { allow: [USER_SUBJECTS.LIST_MODEL_PROFILES] },
            sub: { allow: [] },
        },
    },
    {
        id: getNatsSubjectPath(subjects => subjects.USER_SUBJECTS.GET_MODEL_PROFILE),
        subject: USER_SUBJECTS.GET_MODEL_PROFILE,
        type: 'reply',
        payloadType: 'json',
        queue: MODEL_PROFILE_QUEUE,
        permissions: {
            pub: { allow: [USER_SUBJECTS.GET_MODEL_PROFILE] },
            sub: { allow: [] },
        },
    },
    {
        id: getNatsSubjectPath(subjects => subjects.USER_SUBJECTS.CREATE_MODEL_PROFILE),
        subject: USER_SUBJECTS.CREATE_MODEL_PROFILE,
        type: 'reply',
        payloadType: 'json',
        queue: MODEL_PROFILE_QUEUE,
        permissions: {
            pub: { allow: [USER_SUBJECTS.CREATE_MODEL_PROFILE] },
            sub: { allow: [] },
        },
    },
    {
        id: getNatsSubjectPath(subjects => subjects.USER_SUBJECTS.UPDATE_MODEL_PROFILE),
        subject: USER_SUBJECTS.UPDATE_MODEL_PROFILE,
        type: 'reply',
        payloadType: 'json',
        queue: MODEL_PROFILE_QUEUE,
        permissions: {
            pub: { allow: [USER_SUBJECTS.UPDATE_MODEL_PROFILE] },
            sub: { allow: [] },
        },
    },
    {
        id: getNatsSubjectPath(subjects => subjects.USER_SUBJECTS.DELETE_MODEL_PROFILE),
        subject: USER_SUBJECTS.DELETE_MODEL_PROFILE,
        type: 'reply',
        payloadType: 'json',
        queue: MODEL_PROFILE_QUEUE,
        permissions: {
            pub: { allow: [USER_SUBJECTS.DELETE_MODEL_PROFILE] },
            sub: { allow: [] },
        },
    },
    {
        id: getNatsSubjectPath(subjects => subjects.USER_SUBJECTS.SET_DEFAULT_MODEL_PROFILE),
        subject: USER_SUBJECTS.SET_DEFAULT_MODEL_PROFILE,
        type: 'reply',
        payloadType: 'json',
        queue: MODEL_PROFILE_QUEUE,
        permissions: {
            pub: { allow: [USER_SUBJECTS.SET_DEFAULT_MODEL_PROFILE] },
            sub: { allow: [] },
        },
    },
] as const satisfies readonly EndpointContract[]
