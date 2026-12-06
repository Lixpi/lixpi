import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'

import NatsService, { generateSelfIssuedJWT, NatsSubscriptionStartupError } from './nats-service.ts'
import { errors } from '@nats-io/nats-core'

const {
    connectMock,
    wsConnectMock,
    tokenAuthenticatorMock,
    fromSeedMock,
    jetstreamMock,
    jetstreamManagerMock,
    objmConstructorMock,
    logMock,
    infoMock,
    infoStrMock,
    warnMock,
    errorMock,
} = vi.hoisted(() => ({
    connectMock: vi.fn(),
    wsConnectMock: vi.fn(),
    tokenAuthenticatorMock: vi.fn(),
    fromSeedMock: vi.fn(),
    jetstreamMock: vi.fn(),
    jetstreamManagerMock: vi.fn(),
    objmConstructorMock: vi.fn(),
    logMock: vi.fn(),
    infoMock: vi.fn(),
    infoStrMock: vi.fn(),
    warnMock: vi.fn(),
    errorMock: vi.fn(),
}))

vi.mock('@nats-io/transport-node', () => ({
    connect: (...args: any[]) => connectMock(...args),
}))

vi.mock('@nats-io/nats-core', async (importOriginal) => ({
    ...await importOriginal<typeof import('@nats-io/nats-core')>(),
    wsconnect: (...args: any[]) => wsConnectMock(...args),
    tokenAuthenticator: (...args: any[]) => tokenAuthenticatorMock(...args),
}))

vi.mock('@nats-io/nkeys', () => ({
    fromSeed: (...args: any[]) => fromSeedMock(...args),
}))

vi.mock('@nats-io/jetstream', () => ({
    jetstream: (...args: any[]) => jetstreamMock(...args),
    jetstreamManager: (...args: any[]) => jetstreamManagerMock(...args),
}))

vi.mock('@nats-io/obj', () => ({
    Objm: function(this: any) {
        return objmConstructorMock(...arguments)
    },
}))

vi.mock('@lixpi/debug-tools', () => ({
    log: (...args: any[]) => logMock(...args),
    info: (...args: any[]) => infoMock(...args),
    infoStr: (...args: any[]) => infoStrMock(...args),
    warn: (...args: any[]) => warnMock(...args),
    err: (...args: any[]) => errorMock(...args),
}))

type MockSubscription = {
    [Symbol.asyncIterator]: () => AsyncIterator<any>
    isClosed?: () => boolean
}

const createAsyncIterable = <T>(items: T[]): MockSubscription => ({
    isClosed: () => false,
    [Symbol.asyncIterator]: async function*() {
        for (const item of items) {
            yield item
        }
    },
})

// Stands in for a status iterator the client stopped with an error, which is what
// QueuedIteratorImpl.stop(err) produces for a `for await` consumer.
const createFailingAsyncIterable = (error: unknown): MockSubscription => ({
    [Symbol.asyncIterator]: async function*() {
        throw error
    },
})

const createMockConnection = (overrides: Record<string, any> = {}) => {
    const protocolSubs = new Map(
        overrides.protocolSubs ?? [
            ['noop', { subject: 'noop' }],
        ],
    )

    return {
        getServer: vi.fn().mockReturnValue('nats://localhost:4222'),
        isClosed: vi.fn().mockReturnValue(overrides.isClosed ?? false),
        publish: vi.fn(),
        subscribe: vi.fn().mockReturnValue(createAsyncIterable([])),
        request: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
        drain: vi.fn().mockResolvedValue(undefined),
        flush: vi.fn().mockResolvedValue(undefined),
        status: vi.fn().mockReturnValue(createAsyncIterable([])),
        // An open connection's closed() stays pending until it closes.
        closed: vi.fn().mockReturnValue(new Promise(() => {})),
        protocol: { subscriptions: { subs: protocolSubs } },
        ...overrides,
    } as any
}

// A connection that has closed: its status stream reports `close` and closed()
// has settled, as the client does for a real close.
const createClosedConnection = (overrides: Record<string, any> = {}) => createMockConnection({
    status: vi.fn().mockReturnValue(createAsyncIterable([{ type: 'close' }])),
    closed: vi.fn().mockResolvedValue(undefined),
    ...overrides,
})

const decodeJwtLikePayload = (token: string) => {
    const parts = token.split('.')
    const decodePart = (part: string) => {
        const padded = part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=')

        return JSON.parse(Buffer.from(padded, 'base64').toString())
    }

    return {
        header: decodePart(parts[0]),
        claims: decodePart(parts[1]),
    }
}

describe('NatsService', () => {
    let seedKeyPair: {
        getPublicKey: ReturnType<typeof vi.fn>
        sign: ReturnType<typeof vi.fn>
    }
    let objmMock: any
    let jetstreamClientMock: any
    let jetstreamManagerMockInstance: any
    let connectionMock: ReturnType<typeof createMockConnection>

    const resetSingleton = () => {
        ;(NatsService as any).instance = null
    }

    const flushPending = () => new Promise((resolve) => setTimeout(resolve, 0))

    beforeEach(() => {
        vi.clearAllMocks()
        resetSingleton()
        vi.useRealTimers()

        seedKeyPair = {
            getPublicKey: vi.fn().mockReturnValue('NKEY-TEST-CLIENT'),
            sign: vi.fn().mockReturnValue(Buffer.from('signature')),
        }
        fromSeedMock.mockReturnValue(seedKeyPair)

        objmMock = {
            create: vi.fn(),
            open: vi.fn(),
        }
        objmConstructorMock.mockReturnValue(objmMock)

        jetstreamClientMock = {
            publish: vi.fn(),
            consumers: {
                get: vi.fn(),
            },
        }
        jetstreamMock.mockReturnValue(jetstreamClientMock)

        jetstreamManagerMockInstance = {
            streams: {
                list: vi.fn(),
                info: vi.fn(),
                update: vi.fn(),
                add: vi.fn(),
                delete: vi.fn(),
                purge: vi.fn(),
            },
            consumers: {
                info: vi.fn(),
                add: vi.fn(),
                update: vi.fn(),
            },
        }
        jetstreamManagerMock.mockResolvedValue(jetstreamManagerMockInstance)

        connectionMock = createMockConnection()
        connectMock.mockResolvedValue(connectionMock)
        wsConnectMock.mockResolvedValue(connectionMock)
        tokenAuthenticatorMock.mockImplementation((valueGetter: () => string | undefined) => () => valueGetter())
    })

    afterEach(() => {
        vi.restoreAllMocks()
        vi.clearAllTimers()
    })

    // =============================================================================
    // generateSelfIssuedJWT
    // =============================================================================

    describe('generateSelfIssuedJWT', () => {
        it('encodes a parsable token with expected claims and algorithm', async () => {
            vi.useFakeTimers()
            vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))

            const token = generateSelfIssuedJWT('seed', 'svc:test', 2)
            const {
                claims,
                header,
            } = decodeJwtLikePayload(token)
            expect(token.split('.')).toHaveLength(3)
            expect(header).toEqual({
                typ: 'JWT',
                alg: 'EdDSA',
            })
            expect(claims.sub).toBe('svc:test')
            expect(claims.iss).toBe('NKEY-TEST-CLIENT')
            expect(claims.iat).toBe(Math.floor(Date.now() / 1000))
            expect(claims.exp).toBe(claims.iat + 7200)
            expect(seedKeyPair.sign).toHaveBeenCalledTimes(1)
            vi.useRealTimers()
        })
    })

    // =============================================================================
    // Initialization and connection configuration
    // =============================================================================

    describe('init and connect', () => {
        it('stops connection attempts when the application rejects further authentication', async () => {
            const service = new (NatsService as any)({ onAuthError: async () => false })
            const schedule = vi.spyOn(service, 'scheduleReconnect')
            connectMock.mockRejectedValueOnce(new Error('authorization failed'))
            await service.connect()
            await service.connect()
            expect(connectMock).toHaveBeenCalledOnce()
            expect(service.reconnectTimer).toBeNull()
            expect(service.currentToken).toBeNull()
            expect(schedule).toHaveBeenCalledOnce()
        })

        it('never reuses a rejected token when refresh produces no credential', async () => {
            const service = new (NatsService as any)({ getToken: async () => false })
            service.currentToken = 'old-token'
            await expect(service.refreshToken()).rejects.toThrow('authentication token unavailable')
            expect(service.currentToken).toBeNull()
        })

        it('keeps the authenticator credential until a pending refresh succeeds', async () => {
            const renewal = Promise.withResolvers<string>()
            const getToken = vi.fn<() => Promise<string | false>>()
                .mockResolvedValueOnce('initial-token')
                .mockReturnValueOnce(renewal.promise)
            const broker = createMockConnection({
                status: () => createAsyncIterable([{
                    type: 'error',
                    error: new errors.UserAuthenticationExpiredError('user authentication expired'),
                }]),
            })
            wsConnectMock.mockResolvedValueOnce(broker)
            await NatsService.init({
                webSocket: true,
                getToken,
            })
            const authenticate = tokenAuthenticatorMock.mock.results[0]!.value

            expect(getToken).toHaveBeenCalledTimes(2)
            expect(authenticate()).toBe('initial-token')

            renewal.resolve('renewed-token')
            await flushPending()

            expect(authenticate()).toBe('renewed-token')
        })

        it('closes the connection and notifies the application on authoritative admission denial', async () => {
            const onAccessDenied = vi.fn()
            const service = new (NatsService as any)({ onAccessDenied })
            service.nc = connectionMock
            connectionMock.request.mockResolvedValue({ string: () => JSON.stringify({ error: 'ACCOUNT_ADMISSION_DENIED' }) })
            await service.request('users.get', {})
            expect(onAccessDenied).toHaveBeenCalledOnce()
            expect(connectionMock.close).toHaveBeenCalledOnce()
            await service.connect()
            expect(connectMock).not.toHaveBeenCalled()
        })

        it('keeps the browser connection available when conversation replay reaches a restarting admission service', async () => {
            const onAccessDenied = vi.fn()
            const service = new (NatsService as any)({ onAccessDenied })
            service.nc = connectionMock
            connectionMock.request.mockResolvedValueOnce({ string: () => JSON.stringify({ error: 'ACCOUNT_ADMISSION_UNAVAILABLE' }) })
                .mockResolvedValueOnce({ string: () => JSON.stringify({
                    events: [],
                    hasMore: false,
                    eventSeq: 1,
                }) })
            expect(await service.request('conversation.events.replay', {})).toEqual({ error: 'ACCOUNT_ADMISSION_UNAVAILABLE' })
            expect(onAccessDenied).not.toHaveBeenCalled()
            expect(connectionMock.close).not.toHaveBeenCalled()
            expect(await service.request('conversation.events.replay', {})).toEqual({
                events: [],
                hasMore: false,
                eventSeq: 1,
            })
            expect(connectionMock.request).toHaveBeenCalledTimes(2)
        })

        it('throws only when connection path is configured wrongly and keeps auth retries isolated', async () => {
            const onAuthError = vi.fn()
            const authError: any = new Error('authorization failed')
            authError.name = 'AuthorizationError'
            const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')

            const service = new (NatsService as any)({ onAuthError })
            connectMock.mockRejectedValueOnce(authError)

            await service.connect()

            expect(onAuthError).toHaveBeenCalledWith(authError)
            expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 500)

            // The scheduled reconnect runs on a real timer. Left pending it fires
            // during a later test and adds a stray connect attempt there.
            clearTimeout(service['reconnectTimer'])
        })

        it('only connects once through static init and reuses existing instance', async () => {
            const config = {}
            const service = await NatsService.init(config)
            const secondCall = await NatsService.init(config)

            expect(service).toBe(secondCall)
            expect(connectMock).toHaveBeenCalledTimes(1)
        })

        it('retries the first connect through a DNS soft failure and resolves once the server answers', async () => {
            connectMock.mockRejectedValueOnce(new Error('getaddrinfo EAI_AGAIN lixpi-nats-3'))

            const service = await NatsService.init({ initialConnectMaxAttempts: 3 })

            expect(connectMock).toHaveBeenCalledTimes(2)
            expect(service.isConnected()).toBe(true)
            expect(NatsService.getInstance()).toBe(service)
        })

        it('rejects init when the first connect never succeeds and clears the singleton', async () => {
            connectMock.mockRejectedValue(new Error('getaddrinfo EAI_AGAIN lixpi-nats-3'))

            await expect(NatsService.init({ initialConnectMaxAttempts: 2 }))
                .rejects
                .toThrow('first connect failed after 2 attempts')

            expect(connectMock).toHaveBeenCalledTimes(2)
            expect(NatsService.getInstance()).toBeNull()
        })

        it('keeps a failed reconnect silent and scheduled after the connection was already established', async () => {
            const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
            const service = new (NatsService as any)({})

            await service.connect()
            expect(service.isConnected()).toBe(true)

            // Simulate the connection dropping, then a reconnect attempt that also fails.
            service['nc'] = { isClosed: vi.fn().mockReturnValue(true) } as any
            connectMock.mockRejectedValueOnce(new Error('still down'))

            await expect(service.connect()).resolves.toBeUndefined()
            expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 500)

            clearTimeout(service['reconnectTimer'])
        })

        it('uses wsconnect when webSocket config is enabled', async () => {
            const service = new (NatsService as any)({ webSocket: true })
            await service.connect()

            expect(wsConnectMock).toHaveBeenCalledTimes(1)
            expect(connectMock).not.toHaveBeenCalled()
            expect((service as any).isConnected()).toBe(true)
        })

        it('passes the configured inbox prefix to the NATS connection', async () => {
            const service = new (NatsService as any)({
                webSocket: true,
                inboxPrefix: '_INBOX.757365722d31',
            })

            await service.connect()

            expect(wsConnectMock.mock.calls[0]?.[0]).toMatchObject({
                inboxPrefix: '_INBOX.757365722d31',
            })
        })

        it('notifies registered reconnect listeners after subscriptions are restored', async () => {
            const listener = vi.fn()
            const service = new (NatsService as any)({
                subscriptions: [{
                    subject: 'events',
                    handler: vi.fn(),
                }],
            })
            const stop = service.onReconnect(listener)

            await service.connect()

            expect(connectionMock.subscribe).toHaveBeenCalledWith(
                'events',
                {},
            )
            expect(listener).toHaveBeenCalledOnce()

            stop()
            service['notifyReconnect']()
            expect(listener).toHaveBeenCalledOnce()
        })

        it('retries rejected connections at most two seconds apart and other failures with the full backoff', async () => {
            const service = new (NatsService as any)({ onAuthError: vi.fn() })
            const authorization = new Error('Authorization Violation')
            authorization.name = 'AuthorizationError'
            const delays = async (error: Error) => {
                service['reconnectAttempts'] = 0
                const result: number[] = []

                for (let attempt = 0; attempt < 7; attempt++) {
                    await service['reportConnectError'](error)
                    result.push(service['nextBackoffDelay']())
                }

                return result
            }

            await expect(delays(authorization)).resolves.toEqual([500, 1000, 2000, 2000, 2000, 2000, 2000])
            await expect(delays(new Error('connection refused'))).resolves.toEqual([500, 1000, 2000, 4000, 8000, 16000, 16000])
        })

        it('uses token authenticator flow when token getter is configured', async () => {
            const config = {
                getToken: vi.fn()
                    .mockResolvedValueOnce('first-token')
                    .mockResolvedValueOnce('second-token'),
            }

            const service = new (NatsService as any)(config)
            await service.connect()

            const optionsFirst = connectMock.mock.calls[0][0] as { authenticator: () => string }
            expect(typeof optionsFirst.authenticator).toBe('function')
            expect(await optionsFirst.authenticator()).toBe('first-token')
            expect((config as any).getToken).toHaveBeenCalledTimes(1)

            service['nc'] = {
                isClosed: vi.fn().mockReturnValue(true),
                status: () => createAsyncIterable([]),
                protocol: { subscriptions: { subs: new Map() } },
            } as any
            await service.connect()

            const optionsSecond = connectMock.mock.calls[1][0] as { authenticator: () => string }
            expect(await optionsSecond.authenticator()).toBe('second-token')
            expect((config as any).getToken).toHaveBeenCalledTimes(2)
        })

        it('uses self-issued JWT when nkey seed + userId are configured', async () => {
            const nkeySeed = 'nkey-seed'
            const userId = 'svc:nats'
            const service = new (NatsService as any)({
                nkeySeed,
                userId,
            })
            await service.connect()

            const options = connectMock.mock.calls[0][0] as {
                token?: string
                authenticator?: unknown
            }
            expect(options.token?.split('.')).toHaveLength(3)
            const decodedClaims = decodeJwtLikePayload(options.token || '').claims
            expect(decodedClaims.sub).toBe(userId)
            expect(options.authenticator).toBeUndefined()
        })
    })

    // =============================================================================
    // Pub/Sub and request primitives
    // =============================================================================

    describe('pub/sub and request behavior', () => {
        it('keeps subscriptions initialized using configured subscription metadata', async () => {
            connectionMock = createMockConnection()
            connectionMock.subscribe = vi.fn().mockReturnValue(createAsyncIterable([]))
            const service = new (NatsService as any)({
                subscriptions: [
                    {
                        subject: 'alpha',
                        payloadType: 'json',
                        handler: vi.fn(),
                        type: 'subscribe',
                        queue: 'q1',
                    },
                    {
                        subject: 'beta',
                        payloadType: 'buffer',
                        handler: vi.fn(),
                        type: 'reply',
                    },
                ],
            })
            service['nc'] = connectionMock

            await service['initSubscriptions']()
            expect(service.isConnected()).toBe(true)
            expect(connectionMock.subscribe).toHaveBeenCalledWith('alpha', { queue: 'q1' })
            expect(connectionMock.subscribe).toHaveBeenCalledWith('beta', {})
        })

        it('rejects startup when the broker denies configured subscriptions after subscribe returns', async () => {
            const browserSubject = 'conversation.session.command'
            const queueSubject = 'conversation.session.reports'
            const fixtures = [
                {
                    subject: browserSubject,
                    queue: undefined,
                    type: 'reply' as const,
                },
                {
                    subject: queueSubject,
                    queue: 'api',
                    type: 'subscribe' as const,
                },
            ].map(({
                subject,
                queue,
                type,
            }) => {
                const denial = new errors.PermissionViolationError(
                    'Permissions Violation for Subscription',
                    'subscription',
                    subject,
                    queue,
                )
                let settled = false
                let stop!: () => void
                const closed = new Promise<Error>(resolve => {
                    stop = () => {
                        settled = true
                        resolve(denial)
                    }
                })
                const subscription = {
                    isClosed: () => settled,
                    closed,
                    [Symbol.asyncIterator]: async function* () {
                        throw await closed
                    },
                }

                return {
                    subject,
                    queue,
                    type,
                    subscription,
                    denial,
                    stop,
                }
            })
            const handler = vi.fn()
            const flush = vi.fn(async () => {
                await flushPending()

                for (const { stop } of fixtures)
                    stop()
            })
            const subscribe = vi.fn((subject: string) => fixtures.find(fixture => fixture.subject === subject)!.subscription)
            connectionMock = createMockConnection({
                subscribe,
                flush,
            })
            connectMock.mockResolvedValue(connectionMock)

            const startup = NatsService.init({
                subscriptions: fixtures.map(({
                    subject,
                    queue,
                    type,
                }) => ({
                    subject,
                    queue,
                    type,
                    payloadType: 'json',
                    handler,
                })),
            })

            await expect(startup).rejects.toBeInstanceOf(NatsSubscriptionStartupError)
            await expect(startup).rejects.toMatchObject({
                message: `Required NATS subscription ${browserSubject} was rejected`,
                cause: fixtures[0].denial,
            })
            await flushPending()
            expect(subscribe).toHaveBeenCalledTimes(2)
            expect(flush).toHaveBeenCalledTimes(1)
            expect(connectMock).toHaveBeenCalledTimes(1)
            expect(handler).not.toHaveBeenCalled()
            expect(connectionMock.close).toHaveBeenCalledTimes(1)
            expect(NatsService.getInstance()).toBeNull()

            for (const {
                subject,
                denial,
            } of fixtures)
                expect(errorMock).toHaveBeenCalledWith(`NATS subscription stopped for subject ${subject}`, denial)
        })

        it('logs and ignores publish/subscribe/request when disconnected', async () => {
            const service = new (NatsService as any)({})

            expect(service.publish('subject', { payload: 1 })).toBeUndefined()
            expect(service.subscribe('subject', vi.fn(), {})).toBeNull()
            const requestResult = await service.request('subject', { payload: 1 })
            expect(requestResult).toBeNull()

            expect(errorMock).toHaveBeenCalledWith('NATS client is not connected.')
        })

        it('routes subscribe payload through middleware and calls handler', async () => {
            const handler = vi.fn()
            const middleware = [
                vi.fn(async (data: any) => ({
                    data: {
                        ...data,
                        transformed: true,
                    },
                    msg: data.msg,
                })),
            ]
            const msg = {
                string: vi.fn().mockReturnValue(JSON.stringify({ raw: true })),
            }
            connectionMock.subscribe = vi.fn().mockReturnValue(createAsyncIterable([msg]))
            const service = new (NatsService as any)({
                middleware: middleware,
            })
            service['nc'] = connectionMock

            service.subscribe('topic', handler, {}, 'json')
            await flushPending()

            expect(middleware[0]).toHaveBeenCalledTimes(1)
            expect(handler).toHaveBeenCalledWith({
                raw: true,
                transformed: true,
            }, msg)
        })

        it('replies with encoded payload from handler result', async () => {
            const msg = {
                string: vi.fn().mockReturnValue('{"ping":"ok"}'),
                respond: vi.fn(),
            }
            connectionMock.subscribe = vi.fn().mockReturnValue(createAsyncIterable([msg]))
            const service = new (NatsService as any)({})
            service['nc'] = connectionMock

            service.reply('inbox', async (_data: any) => ({ pong: 'ok' }))
            await flushPending()

            expect(msg.respond).toHaveBeenCalledWith(JSON.stringify({ pong: 'ok' }))
        })

        it('handles requests on one subject concurrently up to the configured limit', async () => {
            const messages = ['a', 'b', 'c'].map(id => ({
                string: vi.fn().mockReturnValue(JSON.stringify({ id })),
                respond: vi.fn(),
            }))
            connectionMock.subscribe = vi.fn().mockReturnValue(createAsyncIterable(messages))
            const service = new (NatsService as any)({ maxConcurrentReplies: 2 })
            service['nc'] = connectionMock
            const started: string[] = []
            const releases = new Map<string, () => void>()

            service.reply('inbox', async ({ id }: { id: string }) => {
                started.push(id)
                await new Promise<void>(resolve => releases.set(id, resolve))

                return { id }
            })
            await flushPending()

            // The first two run together; the third waits for a free slot.
            expect(started).toEqual(['a', 'b'])
            releases.get('b')!()
            await flushPending()
            expect(messages[1].respond).toHaveBeenCalledWith('{"id":"b"}')
            expect(started).toEqual(['a', 'b', 'c'])
            expect(messages[0].respond).not.toHaveBeenCalled()

            releases.get('a')!()
            releases.get('c')!()
            await flushPending()
            expect(messages[0].respond).toHaveBeenCalledWith('{"id":"a"}')
            expect(messages[2].respond).toHaveBeenCalledWith('{"id":"c"}')
        })

        it('handles a failed reply send when the connection is closing', async () => {
            const error = new Error('connection is closing')
            const message = {
                subject: 'inbox',
                json: () => ({}),
                respond: vi.fn(() => { throw error }),
            }
            connectionMock.subscribe = vi.fn().mockReturnValue(createAsyncIterable([message]))
            const service = new (NatsService as any)({})
            service['nc'] = connectionMock

            service.reply('inbox', async () => ({ pong: 'ok' }))

            await flushPending()
            expect(errorMock).toHaveBeenCalledWith('Failed to send NATS reply on subject inbox', error)
        })

        it('replies with a JSON error payload when a reply handler throws', async () => {
            const msg = {
                string: vi.fn().mockReturnValue('{"ping":"ok"}'),
                respond: vi.fn(),
            }
            connectionMock.subscribe = vi.fn().mockReturnValue(createAsyncIterable([msg]))
            const service = new (NatsService as any)({})
            service['nc'] = connectionMock

            service.reply('inbox', async () => {
                throw new Error('CANVAS_ASSET_MEMBERSHIP_MUTATION_REJECTED')
            })
            await flushPending()

            expect(msg.respond).toHaveBeenCalledWith(JSON.stringify({
                error: 'CANVAS_ASSET_MEMBERSHIP_MUTATION_REJECTED',
            }))
            expect(msg.respond).not.toHaveBeenCalledWith('{}')
        })

        it('keeps the reply inside the application scope and rejects a revoked late result', async () => {
            let active = true
            let inside = false
            const msg = {
                string: () => '{"ping":"ok"}',
                respond: vi.fn((payload: string) => {
                    if (!JSON.parse(payload).error)
                        expect(inside).toBe(true)
                }),
            }
            connectionMock.subscribe = vi.fn().mockReturnValue(createAsyncIterable([msg]))
            const service = new (NatsService as any)({
                requestScope: async (_data: unknown, operation: (assertActive: () => void) => Promise<void>) => {
                    inside = true

                    try {
                        await operation(() => {
                            if (!active)
                                throw new Error('ACCOUNT_ADMISSION_DENIED')
                        })
                    } finally {
                        inside = false
                    }
                },
            })
            service['nc'] = connectionMock
            service.reply('inbox', async () => ({ pong: 'ok' }))
            await flushPending()
            expect(msg.respond).toHaveBeenCalledWith('{"pong":"ok"}')
            msg.respond.mockClear()
            service.reply('inbox', async () => {
                active = false

                return { private: 'late result' }
            })
            await flushPending()
            expect(msg.respond).toHaveBeenCalledOnce()
            expect(msg.respond).toHaveBeenCalledWith('{"error":"ACCOUNT_ADMISSION_DENIED"}')
        })

        it('replies with a buffer error message when a buffer reply handler throws', async () => {
            const msg = {
                string: vi.fn().mockReturnValue('ping'),
                respond: vi.fn(),
            }
            connectionMock.subscribe = vi.fn().mockReturnValue(createAsyncIterable([msg]))
            const service = new (NatsService as any)({})
            service['nc'] = connectionMock

            service.reply(
                'inbox',
                async () => {
                    throw new Error('BUFFER_REPLY_FAILED')
                },
                {},
                'buffer',
            )
            await flushPending()

            const response = msg.respond.mock.calls[0]?.[0]
            expect(Buffer.isBuffer(response)).toBe(true)
            expect(response.toString()).toBe('BUFFER_REPLY_FAILED')
        })

        it('returns parsed response from request and respects request timeout', async () => {
            connectionMock.request = vi.fn().mockResolvedValue({
                string: vi.fn().mockReturnValue(JSON.stringify({ ok: true })),
            })
            const service = new (NatsService as any)({})
            service['nc'] = connectionMock

            const response = await service.request('topic', { request: true }, 1000)
            expect(response).toEqual({ ok: true })
            expect(connectionMock.request).toHaveBeenCalledWith(
                'topic',
                JSON.stringify({ request: true }),
                { timeout: 1000 },
            )
        })

        it('prevents regular and durable publication from an invalidated request', async () => {
            const service = new (NatsService as any)({ publicationGuard: () => { throw new Error('ACCOUNT_ADMISSION_DENIED') } })
            service['nc'] = connectionMock
            expect(() => service.publish('private.output', { result: 'late' })).toThrow('ACCOUNT_ADMISSION_DENIED')
            await expect(service.publishJetStream('private.events', { result: 'late' })).rejects.toThrow('ACCOUNT_ADMISSION_DENIED')
            expect(connectionMock.publish).not.toHaveBeenCalled()
            expect(jetstreamClientMock.publish).not.toHaveBeenCalled()
        })
    })

    // =============================================================================
    // Monitoring, status and lifecycle control
    // =============================================================================

    describe('lifecycle and status hooks', () => {
        const countScheduledReconnects = (spy: ReturnType<typeof vi.spyOn>) =>
            spy.mock.calls.filter(([, delay]) => delay === 500).length

        it('renews expired broker leases without forcing an OAuth refresh', async () => {
            const getToken = vi.fn(async () => 'still-valid-oauth-token')
            const onAuthError = vi.fn()
            const service = new (NatsService as any)({
                getToken,
                onAuthError,
            })
            service.nc = createMockConnection({
                status: () => createAsyncIterable([
                    {
                        type: 'error',
                        error: new errors.UserAuthenticationExpiredError('user authentication expired'),
                    },
                    { type: 'disconnect' },
                    { type: 'reconnecting' },
                    { type: 'reconnect' },
                    {
                        type: 'error',
                        error: new errors.UserAuthenticationExpiredError('user authentication expired'),
                    },
                    { type: 'disconnect' },
                    { type: 'reconnecting' },
                    { type: 'reconnect' },
                    { type: 'disconnect' },
                    { type: 'reconnecting' },
                ]),
            })
            service.subscriptionsInitialized = true
            const reconnected = vi.fn()
            service.onReconnect(reconnected)

            service.monitorStatus()
            await flushPending()

            expect(getToken).toHaveBeenCalledTimes(2)
            expect(onAuthError).not.toHaveBeenCalled()
            expect(service.currentToken).toBe('still-valid-oauth-token')
            expect(reconnected).toHaveBeenCalledTimes(2)
            expect(infoMock.mock.calls.filter(([message]) => message === 'NATS -> disconnected to renew admission lease:')).toHaveLength(2)
            expect(infoMock.mock.calls.filter(([message]) => message === 'NATS -> reconnecting to renew admission lease:')).toHaveLength(2)
            expect(errorMock).toHaveBeenCalledExactlyOnceWith('NATS -> disconnected:', { type: 'disconnect' })
            expect(warnMock).toHaveBeenCalledExactlyOnceWith('NATS -> reconnecting:', { type: 'reconnecting' })
        })

        it('warns when the socket needs another dial during lease renewal', async () => {
            connectionMock.status.mockReturnValue(createAsyncIterable([
                {
                    type: 'error',
                    error: new errors.UserAuthenticationExpiredError('user authentication expired'),
                },
                { type: 'disconnect' },
                { type: 'reconnecting' },
                { type: 'reconnecting' },
                { type: 'reconnect' },
            ]))
            await NatsService.init({ getToken: async () => 'cached-token' })
            await flushPending()

            expect(infoMock).toHaveBeenCalledWith('NATS -> reconnecting to renew admission lease:', { type: 'reconnecting' })
            expect(warnMock).toHaveBeenCalledExactlyOnceWith('NATS -> reconnecting:', { type: 'reconnecting' })
            expect(errorMock).not.toHaveBeenCalled()
        })

        it.each(['empty', 'throw'] as const)('clears credentials and reports a failed %s lease renewal', async failure => {
            const refreshError = new Error('token provider failed')
            const getToken = vi.fn<() => Promise<string | false>>().mockResolvedValueOnce('initial-token')

            if (failure === 'throw')
                getToken.mockRejectedValueOnce(refreshError)
            else
                getToken.mockResolvedValueOnce(false)

            connectionMock.status.mockReturnValue(createAsyncIterable([
                {
                    type: 'error',
                    error: new errors.UserAuthenticationExpiredError('user authentication expired'),
                },
                { type: 'disconnect' },
                { type: 'reconnecting' },
            ]))
            await NatsService.init({ getToken })
            await flushPending()

            const authenticate = tokenAuthenticatorMock.mock.results[0]!.value
            expect(authenticate()).toBe('')
            expect(errorMock).toHaveBeenCalledWith(
                'NATS -> admission lease renewal failed:',
                failure === 'throw' ? refreshError : expect.objectContaining({ message: 'NATS -> authentication token unavailable' }),
            )
            expect(errorMock).toHaveBeenCalledWith('NATS -> disconnected:', { type: 'disconnect' })
            expect(warnMock).toHaveBeenCalledWith('NATS -> reconnecting:', { type: 'reconnecting' })
        })

        it('still rejects access when reconnect after lease expiry is unauthorized', async () => {
            const getToken = vi.fn(async () => 'cached-token')
            const onAuthError = vi.fn(async () => false)
            const service = new (NatsService as any)({
                getToken,
                onAuthError,
            })
            const denied = new errors.AuthorizationError('authorization violation')
            service.nc = createMockConnection({
                status: () => createAsyncIterable([
                    {
                        type: 'error',
                        error: new errors.UserAuthenticationExpiredError('user authentication expired'),
                    },
                    {
                        type: 'error',
                        error: denied,
                    },
                ]),
            })

            service.monitorStatus()
            await flushPending()

            expect(errorMock).toHaveBeenCalledWith('NATS -> connection error:', {
                type: 'error',
                error: denied,
            })
            expect(onAuthError).toHaveBeenCalledExactlyOnceWith(denied)
            expect(service.authRejected).toBe(true)
            expect(service.currentToken).toBeNull()
            expect(service.nc.close).toHaveBeenCalledOnce()
            expect(service.reconnectTimer).toBeNull()
        })

        it('monitors every new connection so a second close also schedules a reconnect', async () => {
            const firstConnection = createClosedConnection()
            const secondConnection = createClosedConnection()
            connectMock
                .mockResolvedValueOnce(firstConnection)
                .mockResolvedValueOnce(secondConnection)
            const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')

            const service = new (NatsService as any)({})

            await service.connect()
            await flushPending()

            expect(firstConnection.status).toHaveBeenCalledTimes(1)
            expect(countScheduledReconnects(setTimeoutSpy)).toBe(1)
            clearTimeout(service['reconnectTimer'])

            // Stand in for the reconnect timer firing after the first close.
            firstConnection.isClosed.mockReturnValue(true)
            await service.connect()
            await flushPending()

            expect(connectMock).toHaveBeenCalledTimes(2)
            // The regression: monitorStatus() used to see a monitoring flag that the
            // first loop never cleared and return without touching the new
            // connection, so this second close reached nobody and the service stayed
            // down for good without logging a thing. Each connection now has its own
            // status watcher and close watcher.
            expect(secondConnection.status).toHaveBeenCalledTimes(1)
            expect(countScheduledReconnects(setTimeoutSpy)).toBe(2)
            clearTimeout(service['reconnectTimer'])
        })

        it('reports a failed status iterator and reconnects once the connection has closed', async () => {
            const monitorFailure = new Error('status iterator stopped with an error')
            const service = new (NatsService as any)({})
            const connection = createClosedConnection({
                status: vi.fn().mockReturnValue(createFailingAsyncIterable(monitorFailure)),
            })
            service['nc'] = connection
            service['subscriptionsInitialized'] = true
            const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')

            service['watchClose'](connection)
            service['monitorStatus']()
            await flushPending()

            expect(errorMock).toHaveBeenCalledWith('NATS -> status monitor failed', monitorFailure)
            expect(service['monitoredConnection']).toBeNull()
            expect(service['subscriptionsInitialized']).toBe(false)
            expect(countScheduledReconnects(setTimeoutSpy)).toBe(1)
            clearTimeout(service['reconnectTimer'])
        })

        it('reconnects after a close the status stream never reports', async () => {
            // The client queues `close` and stops the status stream in one step, so a
            // loop still busy with the previous status ends without seeing `close`.
            const service = new (NatsService as any)({})
            const connection = createMockConnection({
                status: vi.fn().mockReturnValue(createAsyncIterable([])),
                closed: vi.fn().mockResolvedValue(undefined),
            })
            service['nc'] = connection
            service['subscriptionsInitialized'] = true
            const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')

            service['watchClose'](connection)
            service['monitorStatus']()
            await flushPending()

            expect(warnMock).toHaveBeenCalledWith('NATS -> connection closed, reconnecting')
            expect(service['subscriptionsInitialized']).toBe(false)
            expect(countScheduledReconnects(setTimeoutSpy)).toBe(1)
            clearTimeout(service['reconnectTimer'])
        })

        it('ignores the close of a connection that a newer one has replaced', async () => {
            const service = new (NatsService as any)({})
            const replaced = createMockConnection({ closed: vi.fn().mockResolvedValue(undefined) })
            service['nc'] = createMockConnection()
            const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')

            service['watchClose'](replaced)
            await flushPending()

            expect(countScheduledReconnects(setTimeoutSpy)).toBe(0)
        })

        it('leaves an intentionally closed connection alone when the monitor loop ends', async () => {
            const service = new (NatsService as any)({})
            const connection = createClosedConnection()
            service['nc'] = connection
            service['intentionalClose'] = true
            const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')

            service['watchClose'](connection)
            service['monitorStatus']()
            await flushPending()

            expect(service['monitoredConnection']).toBeNull()
            expect(countScheduledReconnects(setTimeoutSpy)).toBe(0)
        })

        it('updates connection visibility state after disconnect', async () => {
            const closeSpy = vi.fn().mockResolvedValue(undefined)
            const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
            const service = new (NatsService as any)({})
            service['nc'] = createMockConnection({
                close: closeSpy,
                isClosed: vi.fn().mockReturnValue(false),
            })
            const timer = setTimeout(() => {
                // placeholder
            }, 10000)

            service['reconnectTimer'] = timer as any
            await service.disconnect()

            expect(closeSpy).toHaveBeenCalledTimes(1)
            expect((service as any).intentionalClose).toBe(true)
            expect(clearTimeoutSpy).toHaveBeenCalledWith(timer)
            clearTimeout(timer)
        })

        it('closes with drain and keeps intention-to-close flag', async () => {
            const drainSpy = vi.fn().mockResolvedValue(undefined)
            const service = new (NatsService as any)({})
            service['nc'] = createMockConnection({
                drain: drainSpy,
                isClosed: vi.fn().mockReturnValue(false),
            })

            await service.drain()

            expect(drainSpy).toHaveBeenCalledTimes(1)
            expect((service as any).intentionalClose).toBe(true)
        })

        it('maps subscription wildcards when querying active subscriptions', () => {
            const matching = {
                subject: 'workspace.work-1.event',
                unsubscribe: vi.fn(),
            }
            const ignored = {
                subject: 'chat.direct',
                unsubscribe: vi.fn(),
            }
            const service = new (NatsService as any)({})
            service['nc'] = createMockConnection({
                protocolSubs: [
                    ['a', matching],
                    ['b', ignored],
                ],
                isClosed: vi.fn().mockReturnValue(false),
            })

            const subscriptions = service.getSubscriptions(['workspace.*'])
            expect(subscriptions.get('workspace.work-1.event')).toBe(matching)
            expect(subscriptions.get('chat.direct')).toBeUndefined()
        })

        it('unsubscribes every active subscription when requested', async () => {
            const first = {
                subject: 'a',
                unsubscribe: vi.fn(),
            }
            const second = {
                subject: 'b',
                unsubscribe: vi.fn(),
            }
            const service = new (NatsService as any)({})
            service['nc'] = createMockConnection({
                protocolSubs: [['a', first], ['b', second]],
            })

            await service.unsubscribeAll()

            expect(first.unsubscribe).toHaveBeenCalledTimes(1)
            expect(second.unsubscribe).toHaveBeenCalledTimes(1)
        })
    })

    // =============================================================================
    // JetStream and Object Store wrappers
    // =============================================================================

    describe('JetStream and object store wrappers', () => {
        it('creates object store with default replica factor unless overridden', async () => {
            const objectStore = { meta: true }
            objmMock.create.mockResolvedValue(objectStore)

            const service = new (NatsService as any)({ streamReplicas: 5 })
            service['nc'] = connectionMock
            const result = await service.createObjectStore('bucket', {
                description: 'test',
            })

            expect(result).toBe(objectStore)
            expect(objmMock.create).toHaveBeenCalledWith('bucket', {
                replicas: 5,
                description: 'test',
            })
        })

        it('deletes the JetStream stream that backs an object store', async () => {
            jetstreamManagerMockInstance.streams.delete.mockResolvedValue(true)
            const service = new (NatsService as any)({})
            service['nc'] = connectionMock

            await expect(service.deleteObjectStore('bucket')).resolves.toBe(true)
            expect(jetstreamManagerMockInstance.streams.delete).toHaveBeenCalledWith('OBJ_bucket')
        })

        it('returns null when opening missing object stores or streams', async () => {
            objmMock.open.mockRejectedValue({ code: 404 })
            const service = new (NatsService as any)({})
            service['nc'] = connectionMock

            const streamMissing = await service.getObject('bucket', 'missing')
            const streamMissingInfo = await service.getObjectStream('bucket', 'missing')
            const infoMissing = await service.getObjectInfo('bucket', 'missing')

            expect(streamMissing).toBeNull()
            expect(streamMissingInfo).toBeNull()
            expect(infoMissing).toBeNull()
        })

        it('concatenates chunks from object data stream', async () => {
            const objectStore = {
                get: vi.fn().mockResolvedValue({
                    data: new ReadableStream({ start(controller) {
                        controller.enqueue(new Uint8Array([1, 2]))
                        controller.enqueue(new Uint8Array([3]))
                        controller.close()
                    } }),
                    error: Promise.resolve(null),
                }),
            }
            objmMock.open.mockResolvedValue(objectStore)
            const service = new (NatsService as any)({})
            service['nc'] = connectionMock
            const result = await service.getObject('bucket', 'name')

            expect(result).toEqual(new Uint8Array([1, 2, 3]))
            expect(result?.length).toBe(3)
        })

        it('cancels a stalled read on abort and releases its reader lock', async () => {
            const cleaned = Promise.withResolvers<void>()
            const cancelling = Promise.withResolvers<void>()
            const cancel = vi.fn(async () => {
                cancelling.resolve()
                await cleaned.promise
            })
            const data = new ReadableStream<Uint8Array>({ cancel })
            const objectStore = { get: vi.fn(async () => ({
                data,
                error: Promise.resolve(null),
                info: { size: 1 },
            })) }
            objmMock.open.mockResolvedValue(objectStore)
            const service = new (NatsService as any)({})
            service['nc'] = connectionMock
            const controller = new AbortController()
            const read = service.getObject('bucket', 'name', { signal: controller.signal })
            const rejected = expect(read).rejects.toThrow('stopped')
            await vi.waitFor(() => expect(data.locked).toBe(true))
            controller.abort(new Error('stopped'))
            await cancelling.promise
            await Promise.resolve()
            expect(data.locked).toBe(true)
            cleaned.resolve()
            await rejected
            expect(cancel).toHaveBeenCalledTimes(1)
            expect(data.locked).toBe(false)
        })

        it.each([1, 3])('bounds received bytes even when metadata claims size %s', async size => {
            const cancel = vi.fn()
            const data = new ReadableStream<Uint8Array>({
                start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])) },
                cancel,
            })
            objmMock.open.mockResolvedValue({ get: vi.fn(async () => ({
                data,
                error: Promise.resolve(null),
                info: { size },
            })) })
            const service = new (NatsService as any)({})
            service['nc'] = connectionMock
            await expect(service.getObject('bucket', 'name', { maxBytes: 2 })).rejects.toThrow('NATS_OBJECT_BYTE_LIMIT')
            expect(cancel).toHaveBeenCalledTimes(1)
            expect(data.locked).toBe(false)
        })

        it('returns null for stream message when stream does not exist and throws on other errors', async () => {
            jetstreamManagerMockInstance.streams.list.mockReturnValue(createAsyncIterable([
                { config: { name: 'A' } },
                { config: { name: 'B' } },
            ]))
            jetstreamManagerMockInstance.streams.getMessage = vi.fn().mockRejectedValue({ code: 404 })
            jetstreamManagerMockInstance.streams.info = vi.fn().mockRejectedValue({ code: 404 })
            jetstreamManagerMockInstance.streams.update.mockResolvedValue(undefined)
            jetstreamManagerMockInstance.streams.add.mockResolvedValue({ name: 'stream-1' })

            const service = new (NatsService as any)({})
            service['nc'] = connectionMock
            const names = await service.listStreamNames()
            expect(names).toEqual(['A', 'B'])

            jetstreamManagerMockInstance.streams.purge.mockResolvedValue(undefined)
            await expect(service.purgeJetStreamSubject('stream', 'subject')).resolves.toBeUndefined()

            const messageResult = await service.getJetStreamMessage('stream', { last_by_subj: 'x' })
            expect(messageResult).toBeNull()

            await expect(service.getJetStreamStreamInfoOrNull('missing')).resolves.toBeNull()
            jetstreamManagerMockInstance.streams.info
                .mockRejectedValueOnce({
                    code: 500,
                    message: 'server unavailable',
                })
            await expect(service.getJetStreamStreamInfoOrNull('missing')).rejects.toEqual({
                code: 500,
                message: 'server unavailable',
            })
        })

        it('merges subjects and scales stream replicas when ensuring stream config', async () => {
            jetstreamManagerMockInstance.streams.info.mockResolvedValueOnce({
                config: {
                    name: 'stream-x',
                    subjects: ['a', 'b'],
                    num_replicas: 1,
                },
            })
            jetstreamManagerMockInstance.streams.update.mockResolvedValue(undefined)
            jetstreamManagerMockInstance.streams.info.mockResolvedValueOnce({
                name: 'stream-x',
                config: {
                    name: 'stream-x',
                    subjects: ['a', 'b', 'c'],
                    num_replicas: 1,
                },
            })

            const service = new (NatsService as any)({})
            service['nc'] = connectionMock
            const streamInfo = await service.ensureJetStreamStream({
                name: 'stream-x',
                subjects: ['b', 'c'],
            })

            expect(jetstreamManagerMockInstance.streams.update).toHaveBeenCalledWith(
                'stream-x',
                expect.objectContaining({
                    name: 'stream-x',
                    subjects: ['a', 'b', 'c'],
                    num_replicas: 1,
                }),
            )
            expect(streamInfo.config.subjects).toEqual(['a', 'b', 'c'])
        })

        it('does not mutate an existing stream when the requested config is already current', async () => {
            const streamInfo = {
                config: {
                    name: 'stream-x',
                    subjects: ['a', 'b'],
                    retention: 'workqueue',
                    storage: 'file',
                    max_age: 100,
                },
            }
            jetstreamManagerMockInstance.streams.info.mockResolvedValue(streamInfo)

            const service = new (NatsService as any)({})
            service['nc'] = connectionMock
            const result = await service.ensureJetStreamStream({
                name: 'stream-x',
                subjects: ['a', 'b'],
                retention: 'workqueue',
                storage: 'file',
                max_age: 100,
            })

            expect(result).toBe(streamInfo)
            expect(jetstreamManagerMockInstance.streams.update).not.toHaveBeenCalled()
        })

        it('waits for a closed connection to come back before fetching', async () => {
            jetstreamClientMock.consumers.get.mockResolvedValue({
                fetch: vi.fn().mockResolvedValue(createAsyncIterable([])),
            })
            const service = new (NatsService as any)({})
            const closed = createMockConnection({ isClosed: vi.fn().mockReturnValue(true) })
            service['nc'] = closed

            const processing = service.processJetStreamMessages('stream', 'consumer', async () => undefined)
            await flushPending()

            expect(jetstreamClientMock.consumers.get).not.toHaveBeenCalled()

            service['nc'] = connectionMock
            service['notifyReconnect']()

            await expect(processing).resolves.toBe(0)
            expect(jetstreamClientMock.consumers.get).toHaveBeenCalledWith('stream', 'consumer')
        })

        it('stops waiting for the connection when the service is closed on purpose', async () => {
            const service = new (NatsService as any)({})
            service['nc'] = createMockConnection({ isClosed: vi.fn().mockReturnValue(true) })

            const waiting = service['waitForConnection'](60_000)
            await service.disconnect()

            await expect(waiting).resolves.toBeUndefined()
            expect(service['connectionWaiters'].size).toBe(0)
        })

        it('gives up waiting for the connection after the time limit', async () => {
            vi.useFakeTimers()
            const service = new (NatsService as any)({})
            service['nc'] = createMockConnection({ isClosed: vi.fn().mockReturnValue(true) })

            const waiting = service['waitForConnection'](30_000)
            await vi.advanceTimersByTimeAsync(30_000)

            await expect(waiting).resolves.toBeUndefined()
            expect(service['connectionWaiters'].size).toBe(0)
            vi.useRealTimers()
        })

        it('supports consumeJetStreamMessages with ack and parsing', async () => {
            jetstreamClientMock.consumers.get.mockResolvedValue({
                fetch: vi.fn().mockResolvedValue(createAsyncIterable([
                    {
                        string: vi.fn().mockReturnValue(JSON.stringify({ kind: 'first' })),
                        subject: 'subject.a',
                        seq: 1,
                        ack: vi.fn(),
                    },
                    {
                        string: vi.fn().mockReturnValue(JSON.stringify({ kind: 'second' })),
                        subject: 'subject.b',
                        seq: 2,
                        ack: vi.fn(),
                    },
                ])),
            })

            const service = new (NatsService as any)({})
            service['nc'] = connectionMock
            const messages = await service.consumeJetStreamMessages('stream', 'consumer', { maxMessages: 2 })

            expect(messages).toEqual([
                {
                    data: { kind: 'first' },
                    subject: 'subject.a',
                    seq: 1,
                },
                {
                    data: { kind: 'second' },
                    subject: 'subject.b',
                    seq: 2,
                },
            ])
        })

        it('creates or updates stream consumers and object info entries as expected', async () => {
            const infoObject = { name: 'consumer.1' }
            jetstreamManagerMockInstance.consumers.info.mockResolvedValue(infoObject)
            jetstreamManagerMockInstance.consumers.update.mockResolvedValue(infoObject)
            const service = new (NatsService as any)({})
            service['nc'] = connectionMock

            const existing = await service.ensureJetStreamConsumer('stream', { durable_name: 'c1' })
            expect(existing).toEqual(infoObject)
            expect(jetstreamManagerMockInstance.consumers.update).toHaveBeenCalledWith(
                'stream',
                'c1',
                { durable_name: 'c1' },
            )
            expect(jetstreamManagerMockInstance.consumers.add).not.toHaveBeenCalled()

            jetstreamManagerMockInstance.consumers.info.mockRejectedValueOnce({ code: 10059 })
            const created = await service.ensureJetStreamConsumer('stream', { durable_name: 'c2' })
            expect(jetstreamManagerMockInstance.consumers.add).toHaveBeenCalledWith('stream', { durable_name: 'c2' })
            expect(created).toBeUndefined()
        })

        it('publishes JSON and buffers to JetStream publish API', async () => {
            jetstreamClientMock.publish.mockResolvedValue({ seq: 4 })
            const service = new (NatsService as any)({})
            service['nc'] = connectionMock

            const jsonResult = await service.publishJetStream('subject', { done: true }, { msgID: 'm1' })
            const bufferResult = await service.publishJetStream('subject', new Uint8Array([1, 2]), { msgID: 'm2' })

            expect(jetstreamClientMock.publish).toHaveBeenCalledWith(
                'subject',
                new TextEncoder().encode(JSON.stringify({ done: true })),
                { msgID: 'm1' },
            )
            expect(jetstreamClientMock.publish).toHaveBeenCalledWith('subject', new Uint8Array([1, 2]), { msgID: 'm2' })
            expect(jsonResult).toEqual({ seq: 4 })
            expect(bufferResult).toEqual({ seq: 4 })
        })
    })
})
