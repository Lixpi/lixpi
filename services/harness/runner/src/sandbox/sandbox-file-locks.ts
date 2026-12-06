import { SandboxLaunchError } from './sandbox-types.ts'

export type SandboxFileLockTicket = {
    instanceId: string
    requestId: string
}

export type SandboxFileLockClaim = SandboxFileLockTicket & {
    requestedAt?: number
    acquiredAt?: number
    releasedAt?: number
}

// Each queue belongs to one canonical file. The filesystem authority supplies
// the file identity and authenticated instance, serializes changes, and saves
// the returned queue before it acknowledges ownership or permits a write.
export type SandboxFileLockQueue = readonly SandboxFileLockClaim[]

const sameTicket = (
    first: SandboxFileLockTicket,
    second: SandboxFileLockTicket,
): boolean => first.instanceId === second.instanceId && first.requestId === second.requestId

export const sandboxFileLockHolder = (queue: SandboxFileLockQueue): SandboxFileLockClaim | undefined => queue.find(
    claim => claim.acquiredAt !== undefined && claim.releasedAt === undefined,
)

export const requestSandboxFileLock = (
    queue: SandboxFileLockQueue,
    ticket: SandboxFileLockTicket,
    now: number,
): SandboxFileLockQueue => {
    if (queue.some(claim => sameTicket(claim, ticket)))
        return queue

    if (queue.some(claim => claim.instanceId === ticket.instanceId && claim.releasedAt === undefined))
        throw new SandboxLaunchError('write-conflict', 'This instance already holds or is waiting for this file under another request.')

    return [
        ...queue,
        {
            instanceId: ticket.instanceId,
            requestId: ticket.requestId,
            requestedAt: now,
            ...(sandboxFileLockHolder(queue) === undefined && { acquiredAt: now }),
        },
    ]
}

// Release also cancels a pending request. Keep the receipt for a release
// that reaches the authority before its request so a late retry cannot
// acquire the file. Only release a holder after its writers are fenced.
export const releaseSandboxFileLock = (
    queue: SandboxFileLockQueue,
    ticket: SandboxFileLockTicket,
    now: number,
): SandboxFileLockQueue => {
    const index = queue.findIndex(claim => sameTicket(claim, ticket))

    if (index === -1)
        return [
            ...queue,
            {
                instanceId: ticket.instanceId,
                requestId: ticket.requestId,
                releasedAt: now,
            },
        ]

    const current = queue[index]

    if (current.releasedAt !== undefined)
        return queue

    const next = [...queue]
    next[index] = {
        ...current,
        releasedAt: now,
    }

    if (current.acquiredAt !== undefined) {
        const waiter = next.findIndex(claim => claim.releasedAt === undefined)

        if (waiter !== -1)
            next[waiter] = {
                ...next[waiter],
                acquiredAt: now,
            }
    }

    return next
}
