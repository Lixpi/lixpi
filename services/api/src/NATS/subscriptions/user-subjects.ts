import { createNatsSubscriptions } from '../create-nats-subscriptions.ts'
import {
    type NatsSubjectSubscription,
} from '@lixpi/nats-service'
import { getNatsSubjectPath } from '@lixpi/constants'
import { parseAccountPreferences } from '../../services/account-preferences.ts'
import {
    readAccountConversationLocalModels,
    readAccountOrchestrationOptions,
    readAccountWorkspaceAgentInventory,
    validateAccountOrchestrationUpdate,
} from '../../services/account-orchestration-options.ts'
import { accountModelProfiles } from '../../services/account-model-profiles.ts'

import User from '../../models/user.ts'

// The JWT middleware replaces any supplied identity with the verified subject.
const verifiedUserId = (data: { user?: { userId?: unknown } }): string => {
    const userId = data.user?.userId

    if (
        typeof userId !== 'string'
        || !userId
    )
        throw new Error('CURRENT_USER_UNAVAILABLE')

    return userId
}

export const userSubjects: NatsSubjectSubscription[] = createNatsSubscriptions(
    'user',
    {
        [getNatsSubjectPath(subjects => subjects.USER_SUBJECTS.GET_USER)]: async data => {
            const userId = data.user.userId

            if (!userId) {
                // err('Error: `userId` must be provided when fetching user!')
                throw new Error('`userId` must be provided when fetching user!')
            }

            const user = await User.get(userId)

            if (!user)
                return user

            return {
                ...user,
                ...(data.includeConversationLocalModels === true && { conversationLocalModels: await readAccountConversationLocalModels() }),
                ...(data.includeAgentOrchestrationOptions === true && { agentOrchestrationOptions: await readAccountOrchestrationOptions(user.userId) }),
                ...(data.includeWorkspaceAgentInventory === true && { workspaceAgentInventory: await readAccountWorkspaceAgentInventory() }),
            }
        },
        [getNatsSubjectPath(subjects => subjects.USER_SUBJECTS.UPDATE_PREFERENCES)]: async data => {
            const userId = data.user.userId
            const preferences = parseAccountPreferences(data.preferences)

            if (preferences.orchestration) {
                const current = await User.get(userId)

                if (!current)
                    throw new Error('CURRENT_USER_UNAVAILABLE')

                const embeddedProfiles = current.preferences?.orchestration?.modelConfigurations

                // Embedded profiles stay with the orchestration row until the
                // account's model profile records replace them.
                if (
                    embeddedProfiles
                    && !(await accountModelProfiles.initialized(userId))
                )
                    preferences.orchestration.modelConfigurations = embeddedProfiles

                await validateAccountOrchestrationUpdate(
                    preferences.orchestration,
                    current.preferences?.orchestration,
                    userId,
                )
            }

            return await User.updatePreferences(userId, preferences)
        },
        [getNatsSubjectPath(subjects => subjects.USER_SUBJECTS.LIST_MODEL_PROFILES)]: async data => await accountModelProfiles.list(
            verifiedUserId(data),
            {
                cursor: data.cursor,
                limit: data.limit,
            },
        ),
        [getNatsSubjectPath(subjects => subjects.USER_SUBJECTS.GET_MODEL_PROFILE)]: async data => await accountModelProfiles.get(
            verifiedUserId(data),
            data.profileId,
        ),
        [getNatsSubjectPath(subjects => subjects.USER_SUBJECTS.CREATE_MODEL_PROFILE)]: async data => await accountModelProfiles.create(
            verifiedUserId(data),
            data.profile,
        ),
        [getNatsSubjectPath(subjects => subjects.USER_SUBJECTS.UPDATE_MODEL_PROFILE)]: async data => await accountModelProfiles.update(
            verifiedUserId(data),
            data.profile,
            data.baseRevision,
        ),
        [getNatsSubjectPath(subjects => subjects.USER_SUBJECTS.DELETE_MODEL_PROFILE)]: async data => await accountModelProfiles.delete(
            verifiedUserId(data),
            data.profileId,
            data.baseRevision,
        ),
        [getNatsSubjectPath(subjects => subjects.USER_SUBJECTS.SET_DEFAULT_MODEL_PROFILE)]: async data => await accountModelProfiles.setDefault(
            verifiedUserId(data),
            data.profileId,
            data.baseRevision,
        ),
    },
)
