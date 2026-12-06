import { setTimeout as delay } from 'node:timers/promises'
import {
    CONVERSATION_GRAPH_EXIT_STREAM,
    conversationGraphScope,
} from '@lixpi/constants'
import { warn } from '@lixpi/debug-tools'
import {
    type NatsConnection,
} from '@nats-io/transport-node'
import { AgentGraphIsolatePool } from './graph-isolate.ts'
import {
    type AgentModelRoute,
} from './model-invoker.ts'
import {
    runAgentManifest,
    type AgentGraphExecutor,
    type AgentInputExecutor,
} from './run.ts'
import {
    agentGraphFailureCode,
    createAgentGraphNonce,
    graphDeadlineMs,
    graphDispatchLifetimeMs,
    graphHeartbeat,
    graphSettlementTimeoutMs,
    GraphFrameReader,
    isAgentEnvironment,
    isTerminalRunnerCallback,
    requiresRunnerSettlementAcknowledgement,
    maxCallbacks,
    publishGraphFrame,
    sendInterval,
    sequence,
    validAgentGraphNonce,
    type AgentGraphCall,
    type AgentGraphCallback,
    type AgentGraphExit,
    type AgentEnvironment,
    type AgentManifest,
    type AgentRunResult,
    type GraphOutcome,
    type RunnerInferenceRoute,
} from './wire.ts'

class GraphCallbackFailure extends Error {
    constructor(readonly sequence: number) {
        super('CONVERSATION_GRAPH_CALLBACK_FAILED')
    }
}
const maxPending = 512
const settlementSlots = 16
const maxChildRuns = 32
const maxRetired = 65_536
const settlementAttempts = 4
const clockSkewMs = 5_000

export type AgentRuntimeHostOptions = {
    connection: NatsConnection
    runnerId: string
    capacity: number
    acquireSlot?: (manifest: AgentManifest) => (() => void) | undefined
    routes: ReadonlyMap<string, AgentModelRoute>
    inferenceRoutes?: ReadonlyMap<string, RunnerInferenceRoute>
    stop: AbortSignal
    executeGraph?: AgentGraphExecutor
    executeInput?: AgentInputExecutor
    prepareEnvironment?: (
        environment: AgentEnvironment,
        signal: AbortSignal,
    ) => Promise<void>
}

type ActiveRun = {
    abort: AbortController
    signal: AbortSignal
    childSignal: AbortSignal
    executionNonce: string
    admitted: boolean
    renew: () => void
    environment?: AgentEnvironment
    parent?: ActiveRun
    children: Set<Promise<void>>
    unsettledChildren: boolean
}

type RunOutcome = { result: AgentRunResult } | { error: unknown }
type RetiredRun = {
    expiresAt: number
    settled: boolean
    executionNonce?: string
    admitted?: boolean
}

type PendingCallback = ReturnType<typeof Promise.withResolvers<GraphOutcome<unknown>>> & {
    terminal: boolean
}

// Accepts runs dispatched to one enrolled runner. Experts and questions asked
// inside a run are children of it: they share its slot and stop with it.
export class AgentRuntimeHost {
    readonly closed: Promise<void>
    private readonly scope: string
    private readonly active = new Map<string, ActiveRun>()
    private readonly retired = new Map<string, RetiredRun>()
    private readonly runs = new Set<Promise<void>>()
    private readonly exits: ExitReceipts

    static async open(options: AgentRuntimeHostOptions): Promise<AgentRuntimeHost> {
        if (
            !Number.isSafeInteger(options.capacity)
            || options.capacity < 1
        )
            throw new Error('AGENT_RUNTIME_CAPACITY_INVALID')

        const startup = new AbortController()
        const stop = AbortSignal.any([options.stop, startup.signal])
        const isolates = options.executeGraph ? undefined : new AgentGraphIsolatePool(stop)
        let host: AgentRuntimeHost | undefined

        try {
            await isolates?.ready()
            stop.throwIfAborted()
            host = new AgentRuntimeHost(
                {
                    ...options,
                    stop,
                    executeGraph: options.executeGraph ?? isolates?.run.bind(isolates),
                },
                isolates,
            )
            await options.connection.flush()
            stop.throwIfAborted()

            return host
        } catch (error) {
            startup.abort(error)
            await host?.closed.catch(() => undefined)
            await isolates?.close()

            throw error
        }
    }

    private constructor(
        private readonly options: AgentRuntimeHostOptions,
        private readonly isolates?: AgentGraphIsolatePool,
    ) {
        this.scope = conversationGraphScope(options.runnerId)
        this.exits = new ExitReceipts(options.connection, this.scope)
        this.closed = this.serve()
    }

    status(): {
        capacity: number
        active: number
        routes: string[]
    } {
        return {
            capacity: this.options.capacity,
            active: this.occupied(),
            routes: [...this.options.routes.keys(), ...(this.options.inferenceRoutes?.keys() ?? [])].sort(),
        }
    }

    private occupied(): number {
        let count = 0

        for (const run of this.active.values())
            if (!run.parent)
                count++

        return count
    }

    private async serve(): Promise<void> {
        const jobs = this.options.connection.subscribe(`${this.scope}.dispatch`)
        const reader = new GraphFrameReader()
        const close = (): void => {
            jobs.unsubscribe()

            for (const run of this.active.values())
                run.abort.abort()
        }
        this.options.stop.addEventListener(
            'abort',
            close,
            { once: true },
        )

        if (this.options.stop.aborted)
            close()

        try {
            for await (const job of jobs) {
                const frame = await reader.read(job)

                if (frame)
                    await this.accept(frame)
            }
        } finally {
            close()
            const closingIsolates = this.isolates?.close()
            await Promise.allSettled(this.runs)
            await closingIsolates
            reader.close()
            await this.exits.close()
            this.options.stop.removeEventListener('abort', close)
        }
    }

    private async accept(frame: Record<string, unknown>): Promise<void> {
        const nonce = frame.nonce as string
        this.pruneRetired()

        if (frame.kind === 'cancel') {
            const executionNonce = frame.executionNonce
            const run = this.active.get(nonce)

            if (run) {
                if (
                    executionNonce === undefined
                    || executionNonce === run.executionNonce
                )
                    run.abort.abort()

                return
            }

            const retired = this.retired.get(nonce)

            if (
                executionNonce !== undefined
                && retired?.executionNonce !== executionNonce
            )
                return

            if (!retired) {
                if (this.retired.size >= maxRetired)
                    return

                this.retire(nonce, true)
            }

            const settled = retired?.settled ?? true
            const knownExecutionNonce = retired?.admitted
                || executionNonce
                ? retired?.executionNonce
                : undefined
            await this.publishOutcome(
                nonce,
                settled ? 'stopped' : 'unsettled',
                knownExecutionNonce,
            )

            if (
                settled
                && frame.receiptRequired === true
            )
                void this.exits.record(nonce, knownExecutionNonce)

            return
        }

        if (frame.kind === 'heartbeat') {
            const run = this.active.get(nonce)

            if (
                run
                && (frame.executionNonce === undefined || frame.executionNonce === run.executionNonce)
            )
                run.renew()

            return
        }

        if (
            frame.kind !== 'run'
            || !validManifest(frame.manifest)
            || !validDispatchExpiry(frame.expiresAt)
            || this.options.stop.aborted
            || this.active.has(nonce)
        )
            return

        if (this.retired.has(nonce)) {
            await this.publishOutcome(nonce, 'unavailable')

            return
        }

        const parent = frame.parentNonce === undefined ? undefined : this.parentOf(frame.parentNonce)
        const environment = frame.manifest.kind === 'inference' ? parent?.environment : frame.manifest.environment

        if (
            this.retired.size >= maxRetired
            || (frame.manifest.kind === 'inference' && !this.options.inferenceRoutes?.has(frame.manifest.route))
            || (frame.parentNonce === undefined ? this.occupied() >= this.options.capacity : !parent)
            || (parent?.environment && environment
                && (parent.environment.participantKey !== environment.participantKey || parent.environment.isolation !== environment.isolation))
        ) {
            await this.publishOutcome(nonce, 'unavailable')

            return
        }

        const acquire = parent ? undefined : this.options.acquireSlot
        const releaseSlot = acquire?.(frame.manifest)

        if (
            acquire
            && !releaseSlot
        ) {
            await this.publishOutcome(nonce, 'unavailable')

            return
        }

        this.start(
            nonce,
            frame.manifest,
            frame.receiptRequired === true,
            parent,
            releaseSlot,
        )
    }

    private async publishOutcome(
        nonce: string,
        kind: 'unavailable' | 'stopped' | 'unsettled',
        executionNonce?: string,
    ): Promise<void> {
        await publishGraphFrame(
            this.options.connection,
            `${this.scope}.${nonce}.done`,
            {
                kind,
                nonce,
                ...(executionNonce && { executionNonce }),
            },
        )
    }

    private retire(
        nonce: string,
        settled: boolean,
        executionNonce?: string,
        admitted?: boolean,
    ): void {
        this.retired.set(
            nonce,
            {
                expiresAt: Date.now() + graphDispatchLifetimeMs + clockSkewMs,
                settled,
                ...(executionNonce && { executionNonce }),
                ...(admitted && { admitted }),
            },
        )
    }

    private pruneRetired(): void {
        const now = Date.now()

        for (const [nonce, retired] of this.retired)
            if (
                retired.settled
                && retired.expiresAt <= now
            )
                this.retired.delete(nonce)
    }

    private parentOf(nonce: unknown): ActiveRun | undefined {
        const parent = validAgentGraphNonce(nonce) ? this.active.get(nonce) : undefined

        return parent
            && !parent.parent
            && parent.admitted
            && !parent.childSignal.aborted
            && parent.children.size < maxChildRuns
            ? parent
            : undefined
    }

    private start(
        nonce: string,
        incoming: AgentManifest,
        receiptRequired: boolean,
        parent?: ActiveRun,
        releaseSlot?: () => void,
    ): void {
        const abort = new AbortController()
        const stopChildren = new AbortController()
        const heartbeat = graphHeartbeat(incoming.heartbeat)
        const manifest = {
            ...incoming,
            heartbeat,
        }
        const timeout = heartbeat.intervalMs * heartbeat.missedThreshold
        let expiresAt = Date.now() + timeout
        let expires: ReturnType<typeof setTimeout> | undefined
        const renew = (): void => {
            const now = Date.now()

            if (expiresAt <= now) {
                abort.abort(
                    new Error('CONVERSATION_HEARTBEAT_EXPIRED'),
                )

                return
            }

            expiresAt = now + timeout
            clearTimeout(expires)
            expires = setTimeout(
                () => abort.abort(
                    new Error('CONVERSATION_HEARTBEAT_EXPIRED'),
                ),
                timeout,
            )
            expires.unref()
        }
        const signal = AbortSignal.any([
            this.options.stop,
            abort.signal,
            AbortSignal.timeout(graphDeadlineMs),
            ...(parent ? [parent.childSignal] : []),
        ])
        const run: ActiveRun = {
            abort,
            signal,
            childSignal: AbortSignal.any([signal, stopChildren.signal]),
            executionNonce: createAgentGraphNonce(),
            admitted: false,
            environment: manifest.kind === 'inference' ? parent?.environment : manifest.environment,
            renew,
            ...(parent && { parent }),
            children: new Set(),
            unsettledChildren: false,
        }
        this.active.set(nonce, run)
        renew()
        const done: Promise<void> = (async () => {
            // Register `done` before a synchronous subscription failure can
            // enter cleanup.
            await Promise.resolve()
            let attempt: RunAttempt | undefined
            let released = false

            try {
                attempt = new RunAttempt(
                    this.options,
                    `${this.scope}.${nonce}`,
                    nonce,
                    run.executionNonce,
                    run.signal,
                    () => void (run.admitted = true),
                )
                const outcome = await attempt.execute(manifest)
                // A run has not exited while one of its children still runs.
                stopChildren.abort()
                await Promise.allSettled(run.children)
                this.retire(
                    nonce,
                    attempt.settled && !run.unsettledChildren,
                    run.executionNonce,
                    run.admitted,
                )
                this.active.delete(nonce)
                released = true
                releaseSlot?.()
                await attempt.report(outcome, run.unsettledChildren)
            } catch (error) {
                warn('[AgentRuntime] A run could not report its outcome', error)
            } finally {
                clearTimeout(expires)
                attempt?.close()
                const settled = (attempt?.settled ?? true)
                    && !run.unsettledChildren

                if (
                    parent
                    && !settled
                )
                    parent.unsettledChildren = true

                if (!released) {
                    this.retire(
                        nonce,
                        settled,
                        run.executionNonce,
                        run.admitted,
                    )
                    this.active.delete(nonce)
                    releaseSlot?.()
                }

                try {
                    if (
                        receiptRequired
                        && settled
                        && run.admitted
                    )
                        await this.exits.record(nonce, run.executionNonce)
                } finally {
                    this.runs.delete(done)
                    parent?.children.delete(done)
                }
            }
        })()
        this.runs.add(done)
        parent?.children.add(done)
    }
}

// One dispatched attempt: its callback channel, heartbeat, and outcome frame.
class RunAttempt {
    private readonly pending = new Map<number, PendingCallback>()
    private readonly reader: GraphFrameReader
    private readonly responses: ReturnType<NatsConnection['subscribe']>
    private heartbeat?: ReturnType<typeof setInterval>
    private next = 0
    private unconfirmedTerminal = false
    private admitted = false

    get settled(): boolean {
        return !this.unconfirmedTerminal
    }

    constructor(
        private readonly options: AgentRuntimeHostOptions,
        private readonly attempt: string,
        private readonly nonce: string,
        private readonly executionNonce: string,
        private readonly signal: AbortSignal,
        private readonly onAdmitted: () => void,
    ) {
        this.reader = new GraphFrameReader(nonce)
        this.responses = options.connection.subscribe(
            `${attempt}.response`,
            {
                callback: async (error, message) => {
                    if (!error)
                        this.receive(await this.reader.read(message))
                },
            },
        )
        signal.addEventListener(
            'abort',
            this.stop,
            { once: true },
        )
    }

    async execute(manifest: AgentManifest): Promise<RunOutcome> {
        try {
            await this.options.connection.flush()
            this.signal.throwIfAborted()

            if (manifest.kind !== 'inference')
                await this.options.prepareEnvironment?.(manifest.environment, this.signal)

            await this.call({ operation: 'admit-run' })
            this.admitted = true
            this.onAdmitted()
            this.signal.throwIfAborted()
            await this.reportRunning()
            this.heartbeat = setInterval(
                async () => {
                    try {
                        await this.reportRunning()
                    } catch {
                        // The owner's watchdog handles a lost broker connection.
                    }
                },
                sendInterval(
                    graphHeartbeat(manifest.heartbeat),
                ),
            )
            this.heartbeat.unref()
            const result = await runAgentManifest({
                manifest,
                call: this.call,
                signal: this.signal,
                routes: this.options.routes,
                inferenceRoutes: this.options.inferenceRoutes,
                executeGraph: this.options.executeGraph,
                executeInput: this.options.executeInput,
            })
            this.signal.throwIfAborted()

            return { result }
        } catch (error) {
            return { error }
        }
    }

    async report(
        outcome: RunOutcome,
        unsettledChildren: boolean,
    ): Promise<void> {
        if (
            this.unconfirmedTerminal
            || unsettledChildren
        ) {
            await this.publishDone({ kind: 'unsettled' })

            return
        }

        if (this.signal.aborted) {
            await this.publishDone({ kind: 'stopped' })

            return
        }

        if ('error' in outcome) {
            await this.publishDone({
                kind: this.admitted ? 'failed' : 'admission-denied',
                sequence: callbackSequence(outcome.error),
                code: agentGraphFailureCode(outcome.error),
            })

            return
        }

        try {
            await this.publishDone({
                kind: 'complete',
                ...('inference' in outcome.result ? {} : outcome.result),
            })
        } catch {
            await this.publishDone({
                kind: 'failed',
                code: 'AGENT_RUNTIME_RESULT_LIMIT',
            })
        }
    }

    close(): void {
        clearInterval(this.heartbeat)
        this.signal.removeEventListener('abort', this.stop)
        this.responses.unsubscribe()
        this.reader.close()
    }

    private readonly stop = (): void => {
        for (const operation of this.pending.values())
            if (!operation.terminal)
                operation.resolve({
                    ok: false,
                    error: this.signal.reason,
                })
    }

    private readonly call: AgentGraphCall = async <T>(callback: AgentGraphCallback): Promise<T> => {
        const terminal = isTerminalRunnerCallback(callback)
        const settlement = requiresRunnerSettlementAcknowledgement(callback)

        if (!terminal)
            this.signal.throwIfAborted()

        if (
            this.next >= (terminal ? maxCallbacks : maxCallbacks - settlementSlots)
            || this.pending.size >= (terminal ? maxPending : maxPending - settlementSlots)
        ) {
            this.unconfirmedTerminal ||= settlement

            throw new Error('CONVERSATION_GRAPH_CALLBACK_LIMIT')
        }

        const id = ++this.next
        const operation = {
            ...Promise.withResolvers<GraphOutcome<unknown>>(),
            terminal,
        }
        this.pending.set(id, operation)
        const publish = async (): Promise<void> =>
            await publishGraphFrame(
                this.options.connection,
                `${this.attempt}.callback`,
                {
                    kind: 'callback',
                    nonce: this.nonce,
                    executionNonce: this.executionNonce,
                    sequence: id,
                    callback,
                },
            )

        try {
            const result = terminal
                ? await this.settle(publish, operation.promise)
                : await this.request(publish, operation.promise)

            if (!result.ok)
                throw result.error

            return result.value as T
        } catch (error) {
            this.unconfirmedTerminal ||= settlement

            throw error
        } finally {
            this.pending.delete(id)
        }
    }

    private async request(
        publish: () => Promise<void>,
        response: Promise<GraphOutcome<unknown>>,
    ): Promise<GraphOutcome<unknown>> {
        await publish()

        return await response
    }

    private async settle(
        publish: () => Promise<void>,
        response: Promise<GraphOutcome<unknown>>,
    ): Promise<GraphOutcome<unknown>> {
        for (let attempt = 0; attempt < settlementAttempts; attempt++) {
            try {
                await publish()
            } catch {
                // A disconnected broker may recover before the next send.
            }

            const result = await Promise.race([
                response,
                delay(
                    graphSettlementTimeoutMs / settlementAttempts,
                    undefined,
                    { ref: false },
                ),
            ])

            if (result)
                return result
        }

        throw new Error('AGENT_RUNTIME_SETTLEMENT_UNCONFIRMED')
    }

    private receive(frame: Record<string, unknown> | undefined): void {
        if (
            !frame
            || frame.executionNonce !== this.executionNonce
            || !sequence(frame.sequence)
        )
            return

        const operation = this.pending.get(frame.sequence)

        if (frame.kind === 'ok')
            operation?.resolve({
                ok: true,
                value: frame.value,
            })
        else if (frame.kind === 'failed')
            operation?.resolve({
                ok: false,
                error: new GraphCallbackFailure(frame.sequence),
            })
    }

    private async reportRunning(): Promise<void> {
        if (!this.signal.aborted)
            await this.publishDone({ kind: 'running' })
    }

    private async publishDone(frame: object): Promise<void> {
        await publishGraphFrame(
            this.options.connection,
            `${this.attempt}.done`,
            {
                nonce: this.nonce,
                executionNonce: this.executionNonce,
                ...frame,
            },
        )
    }
}

// An exit receipt proves the attempt stopped even when its owner is gone. It
// stays in memory until the stream confirms the write.
class ExitReceipts {
    private readonly exits = new Map<string, AgentGraphExit>()
    private readonly writing = new Map<string, Promise<void>>()
    private readonly retry: ReturnType<typeof setInterval>

    constructor(
        private readonly connection: NatsConnection,
        private readonly scope: string,
    ) {
        this.retry = setInterval(() => {
            for (const nonce of this.exits.keys())
                void this.record(nonce)
        }, 2_000)
        this.retry.unref()
    }

    async record(
        nonce: string,
        executionNonce?: string,
    ): Promise<void> {
        const inFlight = this.writing.get(nonce)

        if (inFlight)
            return await inFlight

        const receipt = this.exits.get(nonce) ?? {
            nonce,
            ...(executionNonce && { executionNonce }),
            exitedAt: Date.now(),
        }
        this.exits.set(nonce, receipt)
        const write = this.write(receipt)
        this.writing.set(nonce, write)

        try {
            await write
        } finally {
            this.writing.delete(nonce)
        }
    }

    async close(): Promise<void> {
        clearInterval(this.retry)
        const deadline = Date.now() + 5_000

        while (
            this.exits.size
            && Date.now() < deadline
        ) {
            await Promise.allSettled(
                [...this.exits.keys()].map(async nonce => await this.record(nonce)),
            )

            if (this.exits.size)
                await delay(100)
        }

        if (this.exits.size)
            warn('[AgentRuntime] Exit receipts remain unconfirmed', { count: this.exits.size })
    }

    private async write(receipt: AgentGraphExit): Promise<void> {
        if (await this.persist(receipt))
            this.exits.delete(receipt.nonce)
    }

    private async persist(receipt: AgentGraphExit): Promise<boolean> {
        const subject = `${this.scope}.${receipt.nonce}.exit`

        try {
            const reply = await this.connection.request(
                subject,
                Buffer.from(
                    JSON.stringify(receipt),
                ),
                {
                    noMux: true,
                    reply: `${subject}-ack`,
                    timeout: 1_000,
                },
            )
            const acknowledgement = JSON.parse(
                new TextDecoder().decode(reply.data),
            ) as {
                stream?: string
                seq?: number
            }

            return acknowledgement.stream === CONVERSATION_GRAPH_EXIT_STREAM && Number.isSafeInteger(acknowledgement.seq)
        } catch {
            return false
        }
    }
}

const callbackSequence = (error: unknown): number | undefined => {
    for (
        let depth = 0;
        depth < 12
        && error instanceof Error;
        depth++
    ) {
        if (error instanceof GraphCallbackFailure)
            return error.sequence

        error = error.cause
    }

    return undefined
}

const validManifest = (value: unknown): value is AgentManifest => {
    const manifest = value as Partial<AgentManifest> | undefined

    if (
        !manifest
        || typeof manifest !== 'object'
    )
        return false

    if (manifest.kind === 'inference')
        return typeof manifest.route === 'string'
            && /^[a-z0-9][a-z0-9-]{0,63}$/u.test(manifest.route)
            && Boolean(manifest.request)
            && typeof manifest.request?.operation === 'string'
            && Boolean(manifest.request.input)
            && typeof manifest.request.input === 'object'

    if (
        typeof manifest.checkpointThreadId !== 'string'
        || !manifest.checkpointThreadId
        || !isAgentEnvironment(manifest.environment)
    )
        return false

    if (manifest.kind === 'input')
        return typeof manifest.question === 'string'

    return (
        manifest.kind === 'agent'
            && Array.isArray(manifest.tools)
            && typeof manifest.model?.route === 'string'
            && (manifest.privateSandboxLaunchRequestId === undefined
                || (typeof manifest.privateSandboxLaunchRequestId === 'string' && manifest.privateSandboxLaunchRequestId.length > 0 && manifest.privateSandboxLaunchRequestId.length <= 256))
    )
}

const validDispatchExpiry = (value: unknown): value is number => {
    const now = Date.now()

    return typeof value === 'number'
        && Number.isSafeInteger(value)
        && value > now
        && value <= now + graphDispatchLifetimeMs + clockSkewMs
}
