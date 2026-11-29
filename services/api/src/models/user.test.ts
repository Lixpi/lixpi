import {
    afterEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import User from './user.ts'

afterEach(() => vi.unstubAllGlobals())

describe('user account preferences storage', () => {
    it('fences the first write and concurrent edits of orchestration preferences', async () => {
        let preferences: { revision: number } | undefined
        const updateItem = vi.fn(async ({
            updates,
            expressionAttributeValues,
        }: {
            updates: { agentOrchestrationPreferences: { revision: number } }
            expressionAttributeValues?: Record<string, unknown>
        }) => {
            if (preferences?.revision !== expressionAttributeValues?.[':baseRevision'])
                throw { name: 'ConditionalCheckFailedException' }

            preferences = updates.agentOrchestrationPreferences
        })
        vi.stubGlobal('dynamoDBService', { updateItem })
        const initial = {
            baseRevision: 0,
            defaults: {},
            overrides: [],
            launchGrants: [],
        }

        await expect(User.updatePreferences('user-1', { orchestration: initial })).resolves.toMatchObject({
            orchestration: { revision: 1 },
        })
        expect(updateItem.mock.calls[0]?.[0]).toMatchObject({
            conditionExpression: 'attribute_exists(userId) AND attribute_not_exists(#orchestration)',
        })

        const changed = {
            ...initial,
            baseRevision: 1,
            defaults: { placement: 'customer' as const },
        }
        await User.updatePreferences('user-1', { orchestration: changed })
        expect(updateItem.mock.calls[1]?.[0]).toMatchObject({
            conditionExpression: 'attribute_exists(userId) AND #orchestration.#revision = :baseRevision',
            expressionAttributeValues: { ':baseRevision': 1 },
        })
        await expect(User.updatePreferences('user-1', { orchestration: changed })).rejects.toThrow('ACCOUNT_ORCHESTRATION_PREFERENCES_STALE')
        expect(preferences).toMatchObject({
            revision: 2,
            defaults: { placement: 'customer' },
        })
    })

    it('writes independent conditional attributes and reads them as preferences', async () => {
        const row: Record<string, unknown> = {
            userId: 'user-1',
            name: 'Alex',
        }
        const updateItem = vi.fn(async ({ updates }: { updates: Record<string, unknown> }) => {
            for (const [key, value] of Object.entries(updates))
                row[key] = value
        })
        const getItem = vi.fn(async () => ({ ...row }))
        vi.stubGlobal('dynamoDBService', {
            getItem,
            updateItem,
        })
        const agent = {
            contextMode: 'mixed' as const,
            midRunPolicy: 'queue' as const,
        }

        await Promise.all([
            User.updatePreferences('user-1', { appearance: 'system' }),
            User.updatePreferences('user-1', { agent }),
        ])

        expect(updateItem).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({
                key: { userId: 'user-1' },
                conditionExpression: 'attribute_exists(userId)',
                updates: { appearancePreference: 'system' },
            }),
        )
        expect(updateItem).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
                key: { userId: 'user-1' },
                conditionExpression: 'attribute_exists(userId)',
                updates: { agentPreferences: agent },
            }),
        )
        await expect(User.get('user-1')).resolves.toEqual({
            userId: 'user-1',
            name: 'Alex',
            preferences: {
                appearance: 'system',
                agent,
            },
        })
        expect(getItem).toHaveBeenCalledWith(expect.objectContaining({
            key: { userId: 'user-1' },
            consistentRead: true,
        }))
    })
})
