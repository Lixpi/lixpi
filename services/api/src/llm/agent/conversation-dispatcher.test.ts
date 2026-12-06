import {
    afterEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type default as NatsService,
} from '@lixpi/nats-service'
import { AccountRequestContext } from '../../services/account-request-context.ts'
import { ConversationDispatcher } from './conversation-dispatcher.ts'
import {
    conversationDueKey,
    conversationDuePartition,
    type ConversationDispatch,
} from './conversation-repository.ts'
import { createConversationExecutionFixture } from './conversation-test-support.ts'

afterEach(() => vi.restoreAllMocks())

describe('dispatch publication', () => {
    it('publishes a due job while an unrelated shard query is pending', async () => {
        const fixture = await createConversationExecutionFixture()
        const job = fixture.job
        const partition = conversationDuePartition(job.conversationAssetId)
        const key = conversationDueKey(job)
        await fixture.repository.commit([fixture.repository.put(partition, key, job)])
        const earlierShard = Promise.withResolvers<void>()
        const consumer = Promise.withResolvers<void>()
        const query = fixture.repository.query.bind(fixture.repository)
        vi.spyOn(fixture.repository, 'query').mockImplementation(async (partition, prefix, options) => {
            if (partition === 'DISPATCH#0')
                await earlierShard.promise

            return await query(partition, prefix, options)
        })
        const publishJetStream = vi.fn(async () => {})
        const nats = {
            ensureJetStreamStream: async () => {},
            ensureJetStreamConsumer: async () => {},
            publishJetStream,
            processJetStreamMessages: async () => await consumer.promise,
        } as unknown as NatsService
        const dispatcher = new ConversationDispatcher(nats, fixture.repository, async () => 'done')

        await dispatcher.start()

        try {
            await vi.waitFor(() => expect(publishJetStream).toHaveBeenCalledWith(expect.any(String), expect.objectContaining(job)))
            await vi.waitFor(async () => expect(await fixture.repository.read(partition, key)).toBeUndefined())
        } finally {
            dispatcher.stop()
            earlierShard.resolve()
            consumer.resolve()
            await dispatcher.drain()
        }
    })
})

describe('timed recovery dispatch', () => {
    it('keeps the same durable job and asks JetStream to redeliver at the retry time', async () => {
        vi.spyOn(Date, 'now').mockReturnValue(1000)
        const fixture = await createConversationExecutionFixture()
        const job: ConversationDispatch = {
            ...fixture.job,
            jobId: 'recovery',
            purpose: 'session-recovery',
            sessionGeneration: 1,
            participantId: 'lost',
        }
        await fixture.repository.commit([fixture.repository.put(fixture.partition, 'DISPATCH#recovery', job)])
        const finished = Promise.withResolvers<unknown>()
        let claimed = false
        const nats = {
            ensureJetStreamStream: async () => {},
            ensureJetStreamConsumer: async () => {},
            publishJetStream: async () => {},
            processJetStreamMessages: async (_stream, _consumer, handler) => {
                if (claimed) {
                    await finished.promise

                    return
                }

                claimed = true
                const result = await handler({ data: job })
                dispatcher.stop()
                finished.resolve(result)
            },
        } as unknown as NatsService
        const execute = vi.fn(async () => ({ retryAt: 9000 }))
        const dispatcher = new ConversationDispatcher(nats, fixture.repository, execute)
        await dispatcher.start()
        expect(await finished.promise).toEqual({ nakDelayMs: 8000 })
        await dispatcher.drain()
        expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(job))
        expect(await fixture.repository.read(fixture.partition, 'DISPATCH#recovery')).toMatchObject(job)
    })
})

describe('coalesced configuration dispatch', () => {
    it('retains a newer requested revision when the earlier projection finishes', async () => {
        const fixture = await createConversationExecutionFixture()
        const job: ConversationDispatch = {
            ...fixture.job,
            jobId: 'configuration',
            purpose: 'projection',
            projectionRevision: 2,
        }
        await fixture.repository.commit([fixture.repository.put(fixture.partition, 'DISPATCH#configuration', job)])
        vi.spyOn(AccountRequestContext, 'resumeWork').mockImplementation(async (_context, work) => await work())

        const consume = async (replace: boolean) => {
            let claimed = false
            let result: unknown
            let complete: () => void
            const finished = new Promise<void>(resolve => void (complete = resolve))
            let dispatcher: ConversationDispatcher
            const nats = {
                ensureJetStreamStream: async () => {},
                ensureJetStreamConsumer: async () => {},
                publishJetStream: async () => {},
                processJetStreamMessages: async (_stream, _consumer, handler) => {
                    if (claimed)
                        return await finished

                    claimed = true
                    result = await handler({ data: job })
                    dispatcher.stop()
                    complete!()
                },
            } as unknown as NatsService
            const execute = vi.fn(async (stored: ConversationDispatch): Promise<'done'> => {
                if (replace)
                    await fixture.repository.commit([fixture.repository.replace(fixture.partition, 'DISPATCH#configuration', {
                        ...stored,
                        projectionRevision: 3,
                    })])

                return 'done'
            })
            dispatcher = new ConversationDispatcher(nats, fixture.repository, execute)
            await dispatcher.start()
            await finished

            return {
                result,
                execute,
            }
        }

        const first = await consume(true)
        expect(first.result).toEqual({ nakDelayMs: 2000 })
        expect(await fixture.repository.read(fixture.partition, 'DISPATCH#configuration')).toMatchObject({ projectionRevision: 3 })
        const second = await consume(false)
        expect(second.execute).toHaveBeenCalledWith(expect.objectContaining({ projectionRevision: 3 }))
        expect(second.result).toBeUndefined()
        expect(await fixture.repository.read(fixture.partition, 'DISPATCH#configuration')).toBeUndefined()
    })

    it('keeps a newer due revision when publication of the preceding revision is acknowledged', async () => {
        const fixture = await createConversationExecutionFixture()
        const job: ConversationDispatch = {
            ...fixture.job,
            jobId: 'configuration',
            purpose: 'projection',
            projectionRevision: 2,
        }
        const partition = conversationDuePartition(job.conversationAssetId)
        const key = conversationDueKey(job)
        await fixture.repository.commit([fixture.repository.put(partition, key, job)])
        const commit = vi.spyOn(fixture.repository, 'commit')
        let complete: () => void
        const finished = new Promise<void>(resolve => void (complete = resolve))
        let dispatcher: ConversationDispatcher
        const nats = {
            ensureJetStreamStream: async () => {},
            ensureJetStreamConsumer: async () => {},
            processJetStreamMessages: async () => await finished,
            publishJetStream: async () => {
                await fixture.repository.commit([fixture.repository.replace(partition, key, {
                    ...job,
                    projectionRevision: 3,
                })])
                dispatcher.stop()
                complete!()
            },
        } as unknown as NatsService
        dispatcher = new ConversationDispatcher(nats, fixture.repository, async () => 'done')
        await dispatcher.start()
        await finished
        await vi.waitFor(() => expect(commit).toHaveBeenCalledWith([expect.objectContaining({
            type: 'delete',
            conditionExpression: '#projectionRevision = :projectionRevision',
            expressionAttributeValues: { ':projectionRevision': 2 },
        })]))
        expect(await fixture.repository.read(partition, key)).toMatchObject({ projectionRevision: 3 })
    })
})
