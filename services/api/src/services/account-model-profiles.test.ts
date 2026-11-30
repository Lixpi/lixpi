import {
    afterEach,
    expect,
    it,
    vi,
} from 'vitest'
import { AccountModelProfiles } from './account-model-profiles.ts'

afterEach(() => vi.unstubAllGlobals())

it('resumes after the last returned profile when the response byte limit cuts a page short', async () => {
    const userId = 'account'
    const items = ['a', 'b', 'c'].map(id => ({
        userId,
        recordKey: `PROFILE#${id}`,
        profile: {
            id,
            name: 'x'.repeat(230_000),
        },
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
    }))
    const queryItems = vi.fn()
        .mockResolvedValueOnce({ items })
        .mockResolvedValueOnce({ items: items.slice(2) })
    vi.stubGlobal('dynamoDBService', {
        transactRead: vi.fn().mockResolvedValue([{
            profileId: 'a',
            revision: 1,
        }]),
        queryItems,
    })
    const profiles = new AccountModelProfiles()

    const first = await profiles.list(userId)
    expect(first.profiles.map(entry => entry.profile.id)).toEqual(['a', 'b'])
    expect(first.cursor).toBeDefined()

    const second = await profiles.list(userId, { cursor: first.cursor })
    expect(queryItems).toHaveBeenLastCalledWith(expect.objectContaining({
        exclusiveStartKey: {
            userId,
            recordKey: 'PROFILE#b',
        },
    }))
    expect(second.profiles.map(entry => entry.profile.id)).toEqual(['c'])
    expect(second.cursor).toBeUndefined()
})

it('continues a cursor from its last key when profiles change between pages', async () => {
    const userId = 'account'
    const items = new Map(['a', 'b', 'c', 'd'].map(id => [`PROFILE#${id}`, {
        userId,
        recordKey: `PROFILE#${id}`,
        profile: {
            id,
            name: `Profile ${id}`,
        },
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
    }]))
    let catalogRevision = 1
    const queryItems = vi.fn(async ({
        exclusiveStartKey,
        limit,
    }: {
        exclusiveStartKey?: { recordKey: string }
        limit: number
    }) => {
        const remaining = [...items.values()].filter(item => !exclusiveStartKey || item.recordKey > exclusiveStartKey.recordKey)
        const page = remaining.slice(0, limit)

        return {
            items: page,
            ...(remaining.length > page.length
                && page.length
                ? { lastEvaluatedKey: {
                    userId,
                    recordKey: page.at(-1)!.recordKey,
                } }
                : {}),
        }
    })
    vi.stubGlobal('dynamoDBService', {
        transactRead: vi.fn(async () => [{
            profileId: 'a',
            revision: 1,
            catalogRevision,
        }]),
        queryItems,
    })
    const profiles = new AccountModelProfiles()

    const first = await profiles.list(userId, { limit: 2 })
    expect(first.profiles.map(entry => entry.profile.id)).toEqual(['a', 'b'])
    expect(first.catalogRevision).toBe(1)
    expect(first.cursor).toBeDefined()

    items.set('PROFILE#c', {
        ...items.get('PROFILE#c')!,
        profile: {
            id: 'c',
            name: 'Edited profile C',
        },
        revision: 2,
    })
    items.delete('PROFILE#d')
    items.set('PROFILE#e', {
        userId,
        recordKey: 'PROFILE#e',
        profile: {
            id: 'e',
            name: 'New profile E',
        },
        revision: 1,
        createdAt: 2,
        updatedAt: 2,
    })
    catalogRevision = 4

    const second = await profiles.list(userId, {
        limit: 2,
        cursor: first.cursor,
    })
    expect(queryItems).toHaveBeenLastCalledWith(expect.objectContaining({
        exclusiveStartKey: {
            userId,
            recordKey: 'PROFILE#b',
        },
    }))
    expect(second.catalogRevision).toBe(4)
    expect(second.profiles.map(entry => [entry.profile.id, entry.profile.name])).toEqual([
        ['c', 'Edited profile C'],
        ['e', 'New profile E'],
    ])
    expect(second.cursor).toBeUndefined()
})
