import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    releaseSandboxFileLock,
    requestSandboxFileLock,
    sandboxFileLockHolder,
} from './sandbox-file-locks.ts'

const first = {
    instanceId: 'first',
    requestId: 'edit-1',
}
const second = {
    instanceId: 'second',
    requestId: 'edit-1',
}
const third = {
    instanceId: 'third',
    requestId: 'edit-1',
}

describe('sandbox file lock queue', () => {
    it('hands ownership to the first remaining waiter and retains the release time', () => {
        let queue = requestSandboxFileLock([], first, 10)
        queue = requestSandboxFileLock(queue, third, 11)
        queue = requestSandboxFileLock(queue, second, 11)
        expect(requestSandboxFileLock(queue, second, 12)).toBe(queue)
        expect(sandboxFileLockHolder(queue)).toMatchObject(first)
        expect(sandboxFileLockHolder(requestSandboxFileLock([], second, 11))).toMatchObject(second)

        const restored = structuredClone(queue)
        const handedOff = releaseSandboxFileLock(restored, first, 20)
        expect(handedOff).toEqual([
            {
                ...first,
                requestedAt: 10,
                acquiredAt: 10,
                releasedAt: 20,
            },
            {
                ...third,
                requestedAt: 11,
                acquiredAt: 20,
            },
            {
                ...second,
                requestedAt: 11,
            },
        ])
        expect(sandboxFileLockHolder(handedOff)).toMatchObject(third)
        expect(sandboxFileLockHolder(releaseSandboxFileLock(handedOff, third, 30))).toMatchObject(second)
    })

    it('cancels a waiter without granting access and holds ownership across stale retries', () => {
        let queue = requestSandboxFileLock([], first, 1)
        queue = requestSandboxFileLock(queue, second, 2)
        queue = requestSandboxFileLock(queue, third, 3)
        queue = releaseSandboxFileLock(queue, second, 4)
        queue = releaseSandboxFileLock(queue, first, 5)
        expect(sandboxFileLockHolder(queue)).toMatchObject(third)
        expect(queue[1]).toEqual({
            ...second,
            requestedAt: 2,
            releasedAt: 4,
        })
        expect(requestSandboxFileLock(queue, second, 6)).toBe(queue)
        expect(releaseSandboxFileLock(queue, first, 7)).toBe(queue)
        expect(requestSandboxFileLock(queue, first, 8)).toBe(queue)

        const newTicket = {
            ...first,
            requestId: 'edit-2',
        }
        queue = requestSandboxFileLock(queue, newTicket, 9)
        queue = releaseSandboxFileLock(queue, third, 10)
        expect(sandboxFileLockHolder(releaseSandboxFileLock(queue, first, 11))).toMatchObject(newTicket)
    })

    it('scopes tickets to the instance and remembers cancellation before arrival', () => {
        let queue = requestSandboxFileLock([], first, 1)
        expect(() => requestSandboxFileLock(queue, {
            ...first,
            requestId: 'different',
        }, 2)).toThrow('another request')
        queue = releaseSandboxFileLock(queue, second, 3)
        expect(queue[1]).toEqual({
            ...second,
            releasedAt: 3,
        })
        expect(requestSandboxFileLock(queue, second, 4)).toBe(queue)
        expect(sandboxFileLockHolder(queue)).toMatchObject(first)
        expect(sandboxFileLockHolder(releaseSandboxFileLock(queue, first, 5))).toBeUndefined()
    })
})
