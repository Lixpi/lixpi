import { err as debugError } from '@lixpi/debug-tools'
import * as process from 'process'
import { isTransactionConditionalCheckFailure } from '@lixpi/dynamodb-service'
import {
    getDynamoDbTableStageName,
    type AccountPreferences,
    type AccountPreferencesUpdate,
    type User,
} from '@lixpi/constants'

const {
    ORG_NAME,
    STAGE,
} = process.env

export default {
    get: async (userId: string): Promise<User | undefined> => {
        const item = await dynamoDBService.getItem({
            tableName: getDynamoDbTableStageName(
                'USERS',
                ORG_NAME,
                STAGE,
            ),
            key: { userId },
            consistentRead: true,
            origin: `model::User->get( ${userId} )`,
        })

        if (!item)
            return undefined

        const {
            appearancePreference,
            agentPreferences,
            agentOrchestrationPreferences,
            standaloneAccount: _standaloneAccount,
            ...profile
        } = item

        return {
            ...profile,
            preferences: {
                ...(appearancePreference !== undefined ? { appearance: appearancePreference } : {}),
                ...(agentPreferences !== undefined ? { agent: agentPreferences } : {}),
                ...(agentOrchestrationPreferences !== undefined ? { orchestration: agentOrchestrationPreferences } : {}),
            },
        } as User
    },

    updatePreferences: async (userId: string, preferences: AccountPreferencesUpdate): Promise<AccountPreferences> => {
        const {
            orchestration,
            ...independent
        } = preferences
        const {
            appearance,
            agent,
        } = independent
        const baseRevision = orchestration?.baseRevision
        const saved = orchestration && {
            defaults: orchestration.defaults,
            overrides: orchestration.overrides,
            launchGrants: orchestration.launchGrants,
            ...(orchestration.helperLaunch && { helperLaunch: orchestration.helperLaunch }),
            ...(orchestration.modelConfigurations && { modelConfigurations: orchestration.modelConfigurations }),
            revision: orchestration.baseRevision + 1,
        }
        const updates = {
            ...(appearance !== undefined ? { appearancePreference: appearance } : {}),
            ...(agent !== undefined ? { agentPreferences: agent } : {}),
            ...(saved ? { agentOrchestrationPreferences: saved } : {}),
        }
        const condition = baseRevision === undefined
            ? {}
            : baseRevision === 0
                ? {
                    expression: ' AND attribute_not_exists(#orchestration)',
                    names: { '#orchestration': 'agentOrchestrationPreferences' },
                }
                : {
                    expression: ' AND #orchestration.#revision = :baseRevision',
                    names: {
                        '#orchestration': 'agentOrchestrationPreferences',
                        '#revision': 'revision',
                    },
                    values: { ':baseRevision': baseRevision },
                }

        try {
            await updateAccountItem({
                tableName: getDynamoDbTableStageName(
                    'USERS',
                    ORG_NAME,
                    STAGE,
                ),
                key: { userId },
                updates,
                conditionExpression: `attribute_exists(userId)${  condition.expression ?? ''}`,
                ...(condition.names ? { expressionAttributeNames: condition.names } : {}),
                ...(condition.values ? { expressionAttributeValues: condition.values } : {}),
                ...(saved ? { logConditionalCheckFailures: false } : {}),
                origin: 'model::User->updatePreferences()',
            })
        } catch (error) {
            if (
                saved
                && isTransactionConditionalCheckFailure(error)
            )
                throw new Error('ACCOUNT_ORCHESTRATION_PREFERENCES_STALE')

            throw error
        }

        return {
            ...independent,
            ...(saved ? { orchestration: saved } : {}),
        }
    },

    create: async (user: Partial<User>): Promise<User | undefined> => {
        const newUserData = {
            userId: user.userId, // Partition key
            email: user.email,
            name: user.name,
            givenName: user.givenName,
            familyName: user.familyName,
            avatar: user.avatar,
            createdAt: new Date().getTime(),
        }

        try {
            await dynamoDBService.putItem({
                tableName: getDynamoDbTableStageName(
                    'USERS',
                    ORG_NAME,
                    STAGE,
                ),
                item: newUserData,
                origin: 'model::User->create()',
            })

            return newUserData
        } catch (e) {
            debugError('Error creating user:', e)
        }
    },

    update: async ({
        userId,
        email,
        name,
        given_name,
        family_name,
        avatar,
        projects_accessList,
        organizations,
    }: Partial<User> & {
        userId: string
    }): Promise<void> => {
        const currentDate = new Date().getTime()

        try {
            await updateAccountItem({
                tableName: getDynamoDbTableStageName(
                    'USERS',
                    ORG_NAME,
                    STAGE,
                ),
                key: { userId },
                updates: {
                    ...(email && { email }),
                    ...(name && { name }),
                    ...(given_name && { given_name }),
                    ...(family_name && { family_name }),
                    ...(avatar && { avatar }),
                    ...(projects_accessList && { projects_accessList }),
                    ...(organizations && { organizations }),
                    updatedAt: currentDate,
                },
                origin: 'model::User->update()',
            })
        } catch (e) {
            debugError('Error updating user:', e)
        }
    },

    addRecentTag: async ({
        userId,
        tagId,
    }: Pick<User, 'userId'> & { tagId: string }): Promise<any> => {
        try {
            const currentDate = new Date().getTime()

            // Fetch the current recentTags
            const user = await dynamoDBService.getItem({
                tableName: getDynamoDbTableStageName(
                    'USERS',
                    ORG_NAME,
                    STAGE,
                ),
                key: { userId },
                origin: 'model::User->addRecentTag()',
            })

            // Prepare the new recentTags list
            let currentTags = user?.recentTags || []

            // Remove the tag if it already exists, as we'll prepend it
            currentTags = currentTags.filter((id: string) => id !== tagId)

            // Prepend the new tagId and trim the list to maximum 10 items
            const updatedTags = [tagId, ...currentTags].slice(0, 10)

            await updateAccountItem({
                tableName: getDynamoDbTableStageName(
                    'USERS',
                    ORG_NAME,
                    STAGE,
                ),
                key: { userId },
                updateExpression: `SET
                    #recentTags = :updatedTags,
                    #updatedAt = :updatedAt
                `,
                expressionAttributeNames: {
                    '#recentTags': 'recentTags',
                    '#updatedAt': 'updatedAt',
                },
                expressionAttributeValues: {
                    ':updatedTags': updatedTags,
                    ':updatedAt': currentDate,
                },
                origin: 'model::User->addRecentTag()',
            })

            return {
                recentTags: updatedTags,
                updatedAt: currentDate,
            }
        } catch (error) {
            debugError('Error adding recent tag:', error)

            throw error
        }
    },
}
import { updateAccountItem } from '../services/account-model-update.ts'
