import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type ConversationEvent,
    type ConversationFileLock,
} from '@lixpi/constants'
import { ConversationFileLocks } from './conversation-file-locks.ts'
import { createConversationPeerTools } from './conversation-peer-tools.ts'
import { createConversationExecutionFixture } from './conversation-test-support.ts'

const binding = (participantId: string, runnerId: string, access: 'read-write' | 'read-only' = 'read-write') => ({
    organizationId: 'org',
    workspaceId: 'workspace',
    conversationAssetId: 'conversation',
    sessionGeneration: 1,
    participantId,
    runnerId,
    customerId: 'customer',
    instanceId: `instance-${participantId}`,
    leaseExpiresAt: 20_000,
    fileGrants: [{
        resourceId: 'file',
        revision: 'revision',
        access,
    }],
})

const runnerLock = (participantId: string, state: ConversationFileLock['state'], releaseTime?: number) => ({
    participantId,
    fileLockId: 'file-lock-id',
    claimId: `file-claim-${participantId}`,
    resourceId: 'file',
    path: '',
    requestId: `try-${participantId}`,
    state,
    requestedAt: 1_000,
    ...(state !== 'waiting' ? { acquiredAt: 1_000 } : {}),
    ...(releaseTime ? { releasedAt: releaseTime } : {}),
    hostPath: '/secret/host/file',
})

describe(ConversationFileLocks, () => {
    it('aggregates same-session runner claims and retains confirmed releases after binding removal', async () => {
        const test = await createConversationExecutionFixture()
        test.database.pageSize = 100
        const first = binding('one', 'runner-one')
        const second = binding('two', 'runner-two')
        const firstKey = 'PARTICIPANT_BINDING#1#one'
        await test.repository.commit([
            test.repository.put(test.partition, firstKey, first),
            test.repository.put(test.partition, 'PARTICIPANT_BINDING#1#two', second),
            test.repository.put(test.partition, 'PARTICIPANT_BINDING#2#old', {
                ...binding('old', 'runner-old'),
                sessionGeneration: 2,
            }),
        ])
        let firstLock = runnerLock('one', 'held')
        const control = vi.fn(async ({ runnerId }: { runnerId: string }) => ({
            ok: true,
            fileLocks: [runnerId === first.runnerId ? firstLock : runnerLock('two', 'waiting')],
        }))
        const locks = new ConversationFileLocks(test.repository, control)
        const firstPage = await locks.list(test.partition, 1)
        expect(firstPage.fileLocks).toEqual(expect.arrayContaining([
            expect.objectContaining({
                runnerId: first.runnerId,
                state: 'held',
                participantId: 'one',
            }),
            expect.objectContaining({
                runnerId: second.runnerId,
                state: 'waiting',
                participantId: 'two',
            }),
        ]))
        expect(firstPage.fileLocks.every(lock => !('hostPath' in lock))).toBe(true)
        expect(control.mock.calls.map(([route]) => route.runnerId)).toEqual([first.runnerId, second.runnerId])

        await test.repository.commit([test.repository.remove(test.partition, firstKey)])
        firstLock = runnerLock('one', 'released', 2_000)
        expect((await locks.list(test.partition, 1)).fileLocks).toContainEqual(expect.objectContaining({
            participantId: 'one',
            state: 'released',
            releasedAt: 2_000,
        }))
        control.mockRejectedValueOnce(new Error('CONNECTION_LOST'))
        const disconnected = await locks.list(test.partition, 1)
        expect(disconnected.unavailableFileLockRunnerIds).toEqual([first.runnerId])
        expect(disconnected.fileLocks).toContainEqual(expect.objectContaining({
            participantId: 'one',
            state: 'released',
            releasedAt: 2_000,
        }))

        const events = (await test.repository.query<ConversationEvent>(test.partition, 'EVENT#')).items
        expect(events.filter(event => event.type === 'session.file-lock.changed').map(event => event.payload.transition)).toEqual(['requested', 'acquired', 'requested', 'released'])
    })

    it('uses only the fenced caller binding and selected writable resource for mutation', async () => {
        const test = await createConversationExecutionFixture()
        test.database.pageSize = 100
        const participant = binding('one', 'runner-one')
        const reader = binding('reader', 'runner-one', 'read-only')
        await test.repository.commit([
            test.repository.put(test.partition, 'PARTICIPANT_BINDING#1#one', participant),
            test.repository.put(test.partition, 'PARTICIPANT_BINDING#1#reader', reader),
        ])
        const assertCurrent = vi.fn(async () => {})
        const control = vi.fn(async (_route, command) => ({
            ok: true,
            fileLocks: [runnerLock('one', command.action === 'acquire' ? 'held' : 'released', command.action === 'release' ? 2_000 : undefined)],
        }))
        const locks = new ConversationFileLocks(test.repository, control, undefined, () => 1_200)
        const request = {
            action: 'acquire',
            resourceId: 'file',
            path: '',
            requestId: 'try-one',
        } as const
        expect(await locks.mutate(test.partition, {
            ...participant,
            instanceId: 'forged',
        }, 'attempt-1', request, assertCurrent)).toEqual({ status: 'unavailable' })
        expect(await locks.mutate(test.partition, reader, 'attempt-2', request, assertCurrent)).toEqual({ status: 'denied' })
        expect(await locks.mutate(test.partition, participant, 'attempt-1', {
            ...request,
            path: '../secret',
        }, assertCurrent)).toEqual({ status: 'denied' })
        expect(control).not.toHaveBeenCalled()

        const tools = createConversationPeerTools(test.repository, {
            current: async () => ({
                partition: test.partition,
                sessionGeneration: 1,
                participantId: participant.participantId,
                origin: 'attempt-1',
            }),
            callId: () => 'call',
            command: vi.fn(),
            fileLocks: {
                list: scope => locks.list(scope.partition, scope.sessionGeneration),
                mutate: (scope, mutation) => locks.mutate(scope.partition, participant, 'attempt-1', mutation, assertCurrent),
            },
        })
        const input = {
            resourceId: 'file',
            path: '',
            requestId: 'try-one',
        }
        expect(await tools.find(tool => tool.name === 'acquire_session_file_lock')?.execute(input)).toMatchObject({
            status: 'held',
            lock: {
                path: '',
                requestId: 'try-one',
            },
        })
        expect(control).toHaveBeenCalledWith(expect.objectContaining({
            runnerId: participant.runnerId,
            target: expect.objectContaining({
                participantId: 'one',
                instanceId: participant.instanceId,
                conversationId: 'conversation',
                sessionGeneration: 1,
            }),
        }), request)
        expect(await tools.find(tool => tool.name === 'release_session_file_lock')?.execute(input)).toMatchObject({
            status: 'released',
            lock: { releasedAt: 2_000 },
        })
        expect(assertCurrent).toHaveBeenCalledTimes(4)
        expect((await test.repository.query<ConversationEvent>(test.partition, 'EVENT#')).items).toContainEqual(expect.objectContaining({
            type: 'session.file-lock.changed',
            payload: expect.objectContaining({
                transition: 'released',
                attemptId: 'attempt-1',
            }),
        }))
    })
})
