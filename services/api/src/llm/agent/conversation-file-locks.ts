import { createHash } from 'node:crypto'
import {
    type ConversationEvent,
    type ConversationFileLock,
    type ConversationFileLocksPage,
    type ConversationParticipantBinding,
} from '@lixpi/constants'
import {
    isTransactionConditionalCheckFailure,
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import NatsService from '@lixpi/nats-service'
import {
    readBoundGrants,
    type BoundRunnerParticipant,
} from '../../services/agent-runner-bindings.ts'
import {
    conversationSequenceKey,
    conversationSessionState,
    isConversationGenerationOpen,
    type ConversationMeta,
    type ConversationRepository,
} from './conversation-repository.ts'

export type ConversationFileLockMutation = {
    action: 'acquire' | 'release'
    resourceId: string
    path: string
    requestId: string
}

type RunnerTarget = {
    customerId: string
    organizationId: string
    workspaceId: string
    conversationId: string
    sessionGeneration: number
    participantId: string
    instanceId: string
}

type RunnerRoute = {
    runnerId: string
    target: RunnerTarget
}
type RunnerRequest = ConversationFileLockMutation | {
    action: 'list'
    cursor?: string
}
type Control = (
    route: RunnerRoute,
    request: RunnerRequest,
) => Promise<unknown>
type LockState = Omit<ConversationFileLock, 'runnerId'>

const MAX_PAGE_ROWS = 50
const MAX_PAGE_BYTES = 16_000
const MAX_RUNNERS = 24
const SNAPSHOT_CHUNK = 16
const identifier = /^[A-Za-z0-9_-]{1,128}$/u
const token = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/u
const routePrefix = (generation: number): string => `FILE_LOCK_ROUTE#${generation}#`
const activePrefix = (generation: number): string => `FILE_LOCK_ACTIVE#${generation}#`
const releasedPrefix = (generation: number): string => `FILE_LOCK_RELEASED#${generation}#`
const stableKey = (values: string[]): string => createHash('sha256').update(
    JSON.stringify(values),
).digest('hex')
const routeId = (route: RunnerRoute): string => stableKey([route.runnerId, route.target.customerId])
const lockId = (lock: ConversationFileLock): string => stableKey([lock.runnerId, lock.claimId])

const validRelativePath = (path: unknown): path is string => typeof path === 'string'
    && Buffer.byteLength(path) <= 4095
    && (!path || path.split('/').every(part => part && part !== '.' && part !== '..' && !part.includes('\0')))

const asTimestamp = (value: unknown): number | undefined => typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= 0
    ? value
    : undefined

const parseLock = (value: unknown): LockState | undefined => {
    if (
        !value
        || typeof value !== 'object'
        || Array.isArray(value)
    )
        return undefined

    const {
        fileLockId,
        claimId,
        participantId,
        resourceId,
        path,
        requestId,
        state,
        requestedAt: requested,
        acquiredAt: acquired,
        releasedAt: released,
    } = value as Record<string, unknown>

    if (
        typeof fileLockId !== 'string'
        || !token.test(fileLockId)
        || typeof claimId !== 'string'
        || !token.test(claimId)
        || typeof participantId !== 'string'
        || !identifier.test(participantId)
        || typeof resourceId !== 'string'
        || !token.test(resourceId)
        || typeof requestId !== 'string'
        || !token.test(requestId)
        || !validRelativePath(path)
    )
        return undefined

    const requestedAt = asTimestamp(requested)
    const acquiredAt = asTimestamp(acquired)
    const releasedAt = asTimestamp(released)

    if (
        (state !== 'held' || acquiredAt === undefined)
        && (state !== 'waiting' || requestedAt === undefined)
        && (state !== 'released' || releasedAt === undefined)
    )
        return undefined

    return {
        fileLockId,
        claimId,
        participantId,
        resourceId,
        path,
        requestId,
        state,
        ...(requestedAt === undefined ? {} : { requestedAt }),
        ...(acquiredAt === undefined ? {} : { acquiredAt }),
        ...(releasedAt === undefined ? {} : { releasedAt }),
    } as LockState
}

const control: Control = async (
    route,
    request,
) => {
    const subject = `conversation.runner.${Buffer.from(route.runnerId).toString('hex')}.control`

    return await NatsService.getInstance()?.request(
        subject,
        {
            kind: 'file-lock',
            target: route.target,
            ...request,
        },
        2_000,
    )
}

const runnerRoute = (
    binding: BoundRunnerParticipant,
    meta: ConversationMeta,
    generation: number,
): RunnerRoute | undefined => {
    if (
        binding.organizationId !== meta.organizationId
        || binding.workspaceId !== meta.workspaceId
        || binding.conversationAssetId !== meta.conversationAssetId
        || binding.sessionGeneration !== generation
        || typeof binding.runnerId !== 'string'
        || !token.test(binding.runnerId)
        || typeof binding.customerId !== 'string'
        || !token.test(binding.customerId)
        || typeof binding.participantId !== 'string'
        || !identifier.test(binding.participantId)
        || typeof binding.instanceId !== 'string'
        || !token.test(binding.instanceId)
    )
        return undefined

    return {
        runnerId: binding.runnerId,
        target: {
            customerId: binding.customerId,
            organizationId: binding.organizationId,
            workspaceId: binding.workspaceId,
            conversationId: binding.conversationAssetId,
            sessionGeneration: binding.sessionGeneration,
            participantId: binding.participantId,
            instanceId: binding.instanceId,
        },
    }
}

const stripKeys = (row: ConversationFileLock & {
    pk?: string
    sk?: string
}): ConversationFileLock => {
    const {
        pk: _pk,
        sk: _sk,
        ...lock
    } = row

    return lock
}

// The runner enforces the lock on file operations. API projections retain its
// scoped receipts so agents can inspect work across runners and after release.
export class ConversationFileLocks {
    constructor(
        private readonly repository: ConversationRepository,
        private readonly request: Control = control,
        private readonly publish?: (event: ConversationEvent) => Promise<void>,
        private readonly now = Date.now,
    ) {}

    async list(
        pk: string,
        generation: number,
    ): Promise<ConversationFileLocksPage> {
        const meta = await this.repository.read<ConversationMeta>(pk, 'META')

        if (
            !meta
            || meta.sessionClearRequestedAt !== undefined
            || conversationSessionState(meta).sessionGeneration !== generation
        )
            return { fileLocks: [] }

        const [bindings, remembered] = await Promise.all([
            this.repository.query<BoundRunnerParticipant>(
                pk,
                `PARTICIPANT_BINDING#${generation}#`,
                { limit: 100 },
            ),
            this.repository.query<RunnerRoute>(
                pk,
                routePrefix(generation),
                { limit: MAX_RUNNERS },
            ),
        ])
        const routes = new Map(
            remembered.items.map(route => [routeId(route), route]),
        )

        const boundRoutes = await Promise.all(
            bindings.items.map(async binding => {
                const route = runnerRoute(
                    binding,
                    meta,
                    generation,
                )

                if (!route)
                    return undefined

                const grants = await readBoundGrants(
                    this.repository,
                    pk,
                    binding,
                    meta,
                )

                return grants.some(grant => grant.access === 'read-write') ? route : undefined
            }),
        )

        for (const route of boundRoutes) {
            if (route)
                routes.set(
                    routeId(route),
                    route,
                )
        }

        const snapshots = await Promise.all(
            [...routes.values()].slice(0, MAX_RUNNERS).map(
                async route => ({
                    route,
                    rows: await this.readRunner(route, { action: 'list' }),
                }),
            ),
        )

        for (const {
            route,
            rows,
        } of snapshots) {
            if (rows?.length)
                await this.record(
                    pk,
                    route,
                    rows,
                )
        }

        const [active, released, latest] = await Promise.all([
            this.repository.query<ConversationFileLock>(
                pk,
                activePrefix(generation),
                { limit: MAX_PAGE_ROWS },
            ),
            this.repository.query<ConversationFileLock>(
                pk,
                releasedPrefix(generation),
                {
                    limit: MAX_PAGE_ROWS,
                    descending: true,
                },
            ),
            this.repository.read<ConversationMeta>(pk, 'META'),
        ])

        if (
            !latest
            || latest.sessionClearRequestedAt !== undefined
            || conversationSessionState(latest).sessionGeneration !== generation
        )
            return { fileLocks: [] }

        const rows = [...active.items, ...released.items]
        const fileLocks: ConversationFileLock[] = []
        let bytes = 0

        for (const row of rows.slice(0, MAX_PAGE_ROWS)) {
            const lock = stripKeys(row)
            bytes += Buffer.byteLength(
                JSON.stringify(lock),
            )

            if (bytes > MAX_PAGE_BYTES)
                break

            fileLocks.push(lock)
        }

        const unavailableFileLockRunnerIds = [...new Set(
            snapshots.filter(snapshot => !snapshot.rows).map(snapshot => snapshot.route.runnerId),
        )]

        return {
            fileLocks,
            ...(unavailableFileLockRunnerIds.length ? { unavailableFileLockRunnerIds } : {}),
            ...(fileLocks.length < rows.length
                || bindings.cursor
                || remembered.cursor
                || routes.size > MAX_RUNNERS
                || active.cursor
                || released.cursor
                ? { hasMoreFileLocks: true }
                : {}),
        }
    }

    async mutate(
        pk: string,
        caller: ConversationParticipantBinding,
        attemptId: string,
        mutation: ConversationFileLockMutation,
        assertCurrent: () => Promise<void>,
    ): Promise<{
        status: ConversationFileLock['state']
        lock: ConversationFileLock
    } | { status: 'unavailable' | 'denied' }> {
        const binding = await this.repository.read<BoundRunnerParticipant>(
            pk,
            `PARTICIPANT_BINDING#${caller.sessionGeneration}#${caller.participantId}`,
        )
        const meta = await this.repository.read<ConversationMeta>(pk, 'META')

        if (
            !binding
            || !meta
            || !isConversationGenerationOpen(meta, caller.sessionGeneration)
            || binding.leaseExpiresAt <= this.now()
            || binding.runnerId !== caller.runnerId
            || binding.participantId !== caller.participantId
            || binding.instanceId !== caller.instanceId
        )
            return { status: 'unavailable' }

        const route = runnerRoute(
            binding,
            meta,
            caller.sessionGeneration,
        )
        const grants = await readBoundGrants(
            this.repository,
            pk,
            binding,
            meta,
        )

        if (
            !route
            || !validRelativePath(mutation.path)
            || !token.test(mutation.requestId)
            || !grants.some(grant => grant.resourceId === mutation.resourceId && grant.access === 'read-write')
        )
            return { status: 'denied' }

        await assertCurrent()
        const rows = await this.readRunner(route, mutation)
        const row = rows?.find(
            lock =>
                lock.participantId === caller.participantId && lock.resourceId === mutation.resourceId && lock.path === mutation.path && lock.requestId === mutation.requestId,
        )

        if (!row)
            return { status: 'unavailable' }

        const lock = {
            runnerId: route.runnerId,
            ...row,
        }
        await this.record(
            pk,
            route,
            [row],
            attemptId,
        )

        if (mutation.action === 'release')
            await this.observeRunner(pk, route)

        await assertCurrent()

        return {
            status: lock.state,
            lock,
        }
    }

    async observeRunner(
        pk: string,
        route: RunnerRoute,
    ): Promise<void> {
        const rows = await this.readRunner(route, { action: 'list' })

        if (rows?.length)
            await this.record(
                pk,
                route,
                rows,
            )
    }

    private async readRunner(
        route: RunnerRoute,
        request: RunnerRequest,
    ): Promise<LockState[] | undefined> {
        try {
            const rows: LockState[] = []
            let cursor: string | undefined

            do {
                const reply = (await this.request(route, request.action === 'list'
                    && cursor
                    ? {
                        ...request,
                        cursor,
                    }
                    : request)) as
                    | {
                        ok?: boolean
                        fileLocks?: unknown[]
                        nextCursor?: unknown
                    }
                    | undefined

                if (
                    reply?.ok !== true
                    || !Array.isArray(reply.fileLocks)
                )
                    return undefined

                for (const row of reply.fileLocks) {
                    const lock = parseLock(row)

                    if (lock)
                        rows.push(lock)
                }

                const next = request.action === 'list' ? reply.nextCursor : undefined

                if (
                    next !== undefined
                    && (typeof next !== 'string' || !/^[a-f0-9]{64}$/u.test(next) || (cursor && next <= cursor))
                )
                    return undefined

                cursor = typeof next === 'string' ? next : undefined
            } while (cursor)

            return rows
        } catch {
            return undefined
        }
    }

    private async record(
        pk: string,
        route: RunnerRoute,
        rows: LockState[],
        attemptId?: string,
    ): Promise<void> {
        const locks = [...new Map(
            rows.map(row => {
                const lock = {
                    runnerId: route.runnerId,
                    ...row,
                }

                return [lockId(lock), lock]
            }),
        ).values()]

        for (let start = 0; start < locks.length; start += SNAPSHOT_CHUNK)
            await this.commitSnapshot(
                pk,
                route,
                locks.slice(start, start + SNAPSHOT_CHUNK),
                attemptId,
            )
    }

    private async commitSnapshot(
        pk: string,
        route: RunnerRoute,
        locks: ConversationFileLock[],
        attemptId?: string,
    ): Promise<void> {
        const generation = route.target.sessionGeneration

        for (let retry = 0; retry < 5; retry++) {
            const meta = await this.repository.read<ConversationMeta>(pk, 'META')

            if (
                !meta
                || meta.sessionClearRequestedAt !== undefined
                || conversationSessionState(meta).sessionGeneration !== generation
            )
                return

            const updated = await Promise.all(
                locks.map(async observed => {
                    const id = lockId(observed)
                    const key = `FILE_LOCK_CLAIM#${generation}#${id}`
                    const prior = await this.repository.read<ConversationFileLock>(pk, key)
                    const transitions = ([['requested', 'requestedAt'], ['acquired', 'acquiredAt'], ['released', 'releasedAt']] as const).filter(
                        ([, field]) => observed[field] !== undefined && prior?.[field] === undefined,
                    )
                    const lock = prior ? {
                        ...observed,
                        ...stripKeys(prior),
                    } : observed

                    for (const [, field] of transitions)
                        lock[field] = observed[field]

                    lock.state = lock.releasedAt !== undefined
                        ? 'released'
                        : lock.acquiredAt !== undefined
                            ? 'held'
                            : 'waiting'

                    return {
                        id,
                        key,
                        lock,
                        transitions,
                    }
                }),
            )
            const operations: TransactOperation[] = []
            const events: ConversationEvent[] = []
            const now = this.now()

            for (const {
                id,
                key,
                lock,
                transitions,
            } of updated) {
                if (!transitions.length)
                    continue

                operations.push(
                    this.repository.replace(
                        pk,
                        key,
                        lock,
                    ),
                )

                if (lock.releasedAt === undefined)
                    operations.push(
                        this.repository.replace(
                            pk,
                            `${activePrefix(generation)}${id}`,
                            lock,
                        ),
                    )
                else {
                    operations.push(
                        this.repository.remove(pk, `${activePrefix(generation)}${id}`),
                    )
                    operations.push(
                        this.repository.replace(
                            pk,
                            `${releasedPrefix(generation)}${conversationSequenceKey(lock.releasedAt)}#${id}`,
                            lock,
                        ),
                    )
                }

                for (const [transition, field] of transitions) {
                    const state = transition === 'requested'
                        ? 'waiting'
                        : transition === 'acquired'
                            ? 'held'
                            : 'released'
                    const event: ConversationEvent = {
                        protocolVersion: 1,
                        workspaceId: meta.workspaceId,
                        conversationAssetId: meta.conversationAssetId,
                        type: 'session.file-lock.changed',
                        payload: {
                            ...lock,
                            transition,
                            state,
                            ...(attemptId ? { attemptId } : {}),
                        },
                        turnId: null,
                        runId: null,
                        epoch: meta.epoch,
                        eventSeq: meta.eventSeq + events.length + 1,
                        createdAt: lock[field] ?? now,
                    }
                    events.push(event)
                    operations.push(
                        this.repository.put(
                            pk,
                            `EVENT#${conversationSequenceKey(event.eventSeq)}`,
                            event,
                        ),
                    )
                }
            }

            if (!events.length)
                return

            try {
                await this.repository.commit([
                    this.repository.put(
                        pk,
                        'META',
                        {
                            ...meta,
                            revision: meta.revision + 1,
                            eventSeq: meta.eventSeq + events.length,
                            updatedAt: now,
                        },
                        meta.revision,
                    ),
                    this.repository.replace(
                        pk,
                        `${routePrefix(generation)}${routeId(route)}`,
                        route,
                    ),
                    ...operations,
                ])
            } catch (error) {
                if (isTransactionConditionalCheckFailure(error))
                    continue

                throw error
            }

            for (const event of events)
                await this.publish?.(event)

            return
        }

        throw new Error('CONVERSATION_FILE_LOCK_RECORD_BUSY')
    }
}
