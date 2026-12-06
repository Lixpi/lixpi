import { AsyncLocalStorage } from 'node:async_hooks'
import {
    createAgentGraphNonce,
    graphDeadlineMs,
    graphDispatchLifetimeMs,
    graphHeartbeat,
    GraphFrameReader,
    isTerminalRunnerCallback,
    publishGraphFrame,
    sendInterval,
    sequence,
    validAgentGraphFailureCode,
    type AgentGraphCallback,
    type AgentInputOutcome,
    type AgentManifest,
    type AgentRunResult,
    type GraphOutcome,
    type RunnerInferenceCallback,
    type RunnerInferenceResult,
} from '@lixpi/agent-runtime/wire'
import { conversationGraphScope } from '@lixpi/constants'
import { BaseMessage } from '@langchain/core/messages'
import {
    type Msg,
    type NatsConnection,
} from '@nats-io/transport-node'
import {
    ConversationGraphWorkerUnavailable,
    type ConversationAgentDriver,
    type ConversationGraphInvocation,
    type ConversationGraphOwnerPorts,
    type ConversationInputInvocation,
    type ConversationInputOwnerPorts,
    type ConversationRunScope,
} from './conversation-graph-driver.ts'
import {
    ConversationRunAuthority,
    describeConversationGraph,
    describeConversationInput,
} from './conversation-graph-worker-ports.ts'
import {
    RunnerInferenceSettlementRetry,
    runWithRunnerInferenceAuthority,
    type RunnerInferenceDispatcher,
} from './runner-inference-dispatch.ts'

const graphStartMs = 3_000

export const stopConversationGraphHost = async (
    connection: NatsConnection,
    scope: string,
    nonce: string,
    executionNonce?: string,
): Promise<void> =>
    publishGraphFrame(
        connection,
        `${scope}.dispatch`,
        {
            kind: 'cancel',
            nonce,
            receiptRequired: true,
            ...(executionNonce && { executionNonce }),
        },
    )

export type ConversationRunnerSelector = (
    customerId: string,
    route?: string,
    isolation?: 'shared' | 'dedicated',
) => Promise<readonly string[]>

type ConversationOwnerPorts = ConversationGraphOwnerPorts | ConversationInputOwnerPorts
type DispatchAuthority = {
    assertCurrent: () => Promise<void>
    apply: (callback: AgentGraphCallback) => Promise<unknown>
    abandon: () => Promise<void>
}
type DispatchAuthorityFactory = (signal: AbortSignal) => DispatchAuthority

const graphAuthority = (
    owner: ConversationOwnerPorts,
    invocation: ConversationGraphInvocation | ConversationInputInvocation,
): DispatchAuthorityFactory =>
signal => {
    const authority = new ConversationRunAuthority(
        owner,
        invocation.checkpointThreadId,
        signal,
    )

    return {
        assertCurrent: owner.assertCurrent,
        apply: async callback => await authority.apply(callback),
        abandon: async () => await authority.abandon(),
    }
}

type ServedRun = {
    key: string
    customerId: string
    scope: string
    nonce: string
    signal: AbortSignal
}

// The run whose callback is being answered right now. Experts and questions
// started while answering it run beside it on the same runner.
const servedRun = new AsyncLocalStorage<ServedRun>()

// A dispatched run that a full runner refused before starting it.
class RunnerRefused extends Error {}

const answeredInput = (value: unknown): AgentInputOutcome | undefined => {
    const input = value as AgentInputOutcome | undefined

    if (
        !input
        || typeof input !== 'object'
        || (input.interruptId !== undefined && (typeof input.interruptId !== 'string' || input.interruptId.length > 256))
        || (input.answer !== undefined && typeof input.answer !== 'string')
    )
        return undefined

    return {
        ...(input.interruptId !== undefined && { interruptId: input.interruptId }),
        ...(input.answer !== undefined && { answer: input.answer }),
    }
}

const runResult = (
    manifest: AgentManifest,
    frame: Record<string, unknown>,
    inferenceResult?: RunnerInferenceResult,
): AgentRunResult | undefined => {
    if (manifest.kind === 'inference')
        return inferenceResult && { inference: inferenceResult }

    if (manifest.kind === 'input') {
        const input = answeredInput(frame.input)

        return input && { input }
    }

    return Array.isArray(frame.messages)
        && frame.messages.every(BaseMessage.isInstance)
        ? { messages: frame.messages as BaseMessage[] }
        : undefined
}

// One dispatch to one runner: subscriptions, liveness, callback answers, and
// the confirmation that the remote attempt ended.
class DispatchedRun {
    private readonly nonce = createAgentGraphNonce()
    private readonly active = new AbortController()
    // Ends the children with the unavailable error, which leaves an expert
    // resumable instead of recording it as failed.
    private readonly children = new AbortController()
    private readonly outcome = Promise.withResolvers<GraphOutcome<AgentRunResult>>()
    private readonly replies = new Map<number, Promise<Record<string, unknown>>>()
    private readonly terminalApplications = new Set<Promise<Record<string, unknown>>>()
    private readonly seen = new Set<number>()
    private readonly stopped = Promise.withResolvers<void>()
    private readonly errors = new Map<number, unknown>()
    private readonly runInOwnerScope = AsyncLocalStorage.snapshot()
    private readonly signal: AbortSignal
    private readonly attempt: string
    private readonly served: ServedRun
    private readonly authority: DispatchAuthority
    private readonly host?: ConversationRunScope['host']
    private liveness?: ReturnType<typeof setTimeout>
    private exitConfirmed = false
    private admitted = false
    private admissionStarted = false
    private executionNonce?: string
    private inferenceResult?: RunnerInferenceResult
    private inferenceResultSequence?: number
    private closing = false

    constructor(
        private readonly connection: NatsConnection,
        private readonly scope: string,
        private readonly manifest: AgentManifest,
        private readonly invocation: ConversationRunScope,
        createAuthority: DispatchAuthorityFactory,
        private readonly parent?: ServedRun,
    ) {
        this.signal = AbortSignal.any([
            this.active.signal,
            invocation.signal,
            AbortSignal.timeout(graphDeadlineMs),
            ...(parent ? [parent.signal] : []),
        ])
        this.attempt = `${scope}.${this.nonce}`
        this.served = parent ?? {
            key: invocation.authority.key,
            customerId: invocation.authority.customerId,
            scope,
            nonce: this.nonce,
            signal: this.children.signal,
        }
        // A child's exit is part of its parent's exit, so only the parent
        // needs a durable receipt.
        this.host = parent ? undefined : invocation.host
        this.authority = createAuthority(this.signal)
    }

    async run(): Promise<AgentRunResult> {
        const aborted = (): void => {
            this.stopChildren()
            this.reject(this.signal.reason)
        }
        const heartbeat = graphHeartbeat(this.invocation.heartbeat)
        this.signal.throwIfAborted()
        this.signal.addEventListener(
            'abort',
            aborted,
            { once: true },
        )
        const callbackReader = new GraphFrameReader(this.nonce)
        const callbacks = this.connection.subscribe(
            `${this.attempt}.callback`,
            {
                callback: (error, message) => {
                    if (!error)
                        void this.receiveCallback(callbackReader, message)
                },
            },
        )
        const resultReader = new GraphFrameReader(this.nonce)
        const results = this.connection.subscribe(
            `${this.attempt}.done`,
            {
                callback: (error, message) => {
                    if (!error)
                        void this.receiveResult(
                            resultReader,
                            message,
                            heartbeat.intervalMs * heartbeat.missedThreshold,
                        )
                },
            },
        )
        let submitted = false
        let keepAlive: ReturnType<typeof setInterval> | undefined

        try {
            await this.connection.flush()
            this.signal.throwIfAborted()
            await this.host?.assigned(this.nonce, this.scope)
            this.watch(graphStartMs)
            submitted = true
            await publishGraphFrame(
                this.connection,
                `${this.scope}.dispatch`,
                {
                    kind: 'run',
                    nonce: this.nonce,
                    manifest: this.manifest,
                    receiptRequired: Boolean(this.host),
                    expiresAt: Date.now() + graphDispatchLifetimeMs,
                    ...(this.parent && { parentNonce: this.parent.nonce }),
                },
            )
            keepAlive = setInterval(
                () => void this.reportCurrent(),
                sendInterval(heartbeat),
            )
            keepAlive.unref()
            const result = await this.outcome.promise

            if (!result.ok)
                throw result.error

            return result.value
        } finally {
            this.signal.removeEventListener('abort', aborted)
            clearTimeout(this.liveness)
            clearInterval(keepAlive)
            this.active.abort()
            this.stopChildren()

            if (
                submitted
                && !this.exitConfirmed
                && !this.connection.isClosed()
            )
                await publishGraphFrame(
                    this.connection,
                    `${this.scope}.dispatch`,
                    {
                        kind: 'cancel',
                        nonce: this.nonce,
                        receiptRequired: Boolean(this.host),
                        ...(this.executionNonce && { executionNonce: this.executionNonce }),
                    },
                ).catch(() => undefined)

            if (
                submitted
                && !this.exitConfirmed
                && !this.connection.isClosed()
            ) {
                let timeout: ReturnType<typeof setTimeout> | undefined

                try {
                    await Promise.race([
                        this.stopped.promise,
                        new Promise<void>(resolve => void (timeout = setTimeout(resolve, 30_000))),
                    ])
                } finally {
                    clearTimeout(timeout)
                }
            }

            // Finish terminal writes already admitted while the runner was
            // draining before authority can abandon or mark the work unknown.
            while (this.terminalApplications.size)
                await Promise.allSettled(this.terminalApplications)

            this.closing = true
            callbacks.unsubscribe()
            results.unsubscribe()
            callbackReader.close()
            resultReader.close()
            await this.authority.abandon()

            if (this.exitConfirmed)
                await this.host?.exited(this.nonce)
        }
    }

    private stopChildren(): void {
        this.children.abort(
            new ConversationGraphWorkerUnavailable(),
        )
    }

    private watch(duration: number): void {
        clearTimeout(this.liveness)
        this.liveness = setTimeout(
            () => this.active.abort(
                new ConversationGraphWorkerUnavailable(),
            ),
            duration,
        )
        this.liveness.unref()
    }

    private async reportCurrent(): Promise<void> {
        if (this.signal.aborted)
            return

        try {
            await publishGraphFrame(
                this.connection,
                `${this.scope}.dispatch`,
                {
                    kind: 'heartbeat',
                    nonce: this.nonce,
                    ...(this.executionNonce && { executionNonce: this.executionNonce }),
                },
            )
        } catch {
            // The execution host stops at its last confirmed deadline.
        }
    }

    private async receiveCallback(
        reader: GraphFrameReader,
        message: Msg,
    ): Promise<void> {
        const frame = await reader.read(message)

        if (
            frame?.kind !== 'callback'
            || this.closing
            || !sequence(frame.sequence)
            || !frame.callback
            || typeof frame.callback !== 'object'
        )
            return

        const id = frame.sequence
        const callback = frame.callback as AgentGraphCallback

        if (
            typeof frame.executionNonce !== 'string'
            || !/^[a-f0-9]{48}$/u.test(frame.executionNonce)
        )
            return

        if (
            !this.executionNonce
            && callback.operation === 'admit-run'
        )
            this.executionNonce = frame.executionNonce

        if (frame.executionNonce !== this.executionNonce)
            return

        const terminal = isTerminalRunnerCallback(callback)

        if (
            this.signal.aborted
            && !terminal
        )
            return

        let pending = this.replies.get(id)

        if (!pending) {
            if (this.seen.has(id))
                return

            this.seen.add(id)
            pending = this.answer(callback, id)
            this.replies.set(id, pending)

            if (terminal)
                this.terminalApplications.add(pending)
        }

        try {
            const reply = await pending

            if (terminal)
                this.terminalApplications.delete(pending)

            if (reply.kind === 'retry') {
                if (this.replies.get(id) === pending) {
                    this.replies.delete(id)
                    this.seen.delete(id)
                }

                return
            }

            if (
                this.signal.aborted
                && !terminal
            )
                return

            await this.respond(id, reply)
        } catch {
            if (!terminal)
                await this.respond(id, { kind: 'failed' }).catch(() => undefined)
        } finally {
            // Only terminal acknowledgements are retried. Graph replies can
            // contain large message histories and must not accumulate.
            if (!terminal)
                this.replies.delete(id)
        }
    }

    private async answer(
        callback: AgentGraphCallback,
        id: number,
    ): Promise<Record<string, unknown>> {
        try {
            const value = await this.runInOwnerScope(
                async () => await servedRun.run(
                    this.served,
                    async () => await runWithRunnerInferenceAuthority(this.invocation.authority, async () => {
                        if (callback.operation === 'admit-run') {
                            this.signal.throwIfAborted()

                            if (this.admissionStarted)
                                throw new Error('CONVERSATION_GRAPH_ADMISSION_DENIED')

                            this.admissionStarted = true
                            await this.authority.assertCurrent()
                            await this.host?.admit(this.nonce, this.executionNonce!)
                            this.signal.throwIfAborted()
                            this.admitted = true

                            return undefined
                        }

                        if (!this.admitted)
                            throw new Error('CONVERSATION_GRAPH_ADMISSION_DENIED')

                        if (callback.operation === 'inference-result') {
                            if (
                                this.manifest.kind !== 'inference'
                                || callback.result?.operation !== this.manifest.request.operation
                                || (this.inferenceResultSequence !== undefined && this.inferenceResultSequence !== id)
                            )
                                throw new Error('MODEL_INFERENCE_RESULT_INVALID')

                            this.inferenceResultSequence = id
                            const result = await this.authority.apply(callback)
                            this.inferenceResult = callback.result

                            return result
                        }

                        return await this.authority.apply(callback)
                    }),
                ),
            )

            return {
                kind: 'ok',
                value,
            }
        } catch (failure) {
            if (
                failure instanceof RunnerInferenceSettlementRetry
                && isTerminalRunnerCallback(callback)
            )
                return { kind: 'retry' }

            this.errors.set(id, failure)

            return { kind: 'failed' }
        }
    }

    private async respond(
        id: number,
        reply: Record<string, unknown>,
    ): Promise<void> {
        await publishGraphFrame(
            this.connection,
            `${this.attempt}.response`,
            {
                ...reply,
                nonce: this.nonce,
                sequence: id,
                executionNonce: this.executionNonce,
            },
        )
    }

    private async receiveResult(
        reader: GraphFrameReader,
        message: Msg,
        heartbeatWindow: number,
    ): Promise<void> {
        const frame = await reader.read(message)

        if (!frame)
            return

        if (
            this.executionNonce
            && frame.executionNonce !== this.executionNonce
        )
            return

        if (frame.kind === 'stopped') {
            this.exitConfirmed = true
            this.stopped.resolve()
            this.reject(
                new ConversationGraphWorkerUnavailable(),
            )

            return
        }

        if (
            frame.kind === 'unsettled'
            || frame.kind === 'admission-denied'
        ) {
            this.stopped.resolve()
            this.reject(
                new ConversationGraphWorkerUnavailable(),
            )

            return
        }

        if (this.signal.aborted)
            return

        if (
            !this.admitted
            && frame.kind !== 'unavailable'
        )
            return

        switch (frame.kind) {
            case 'running':
                this.watch(heartbeatWindow)

                return
            case 'unavailable':
                if (
                    this.executionNonce
                    || this.admissionStarted
                )
                    this.reject(
                        new ConversationGraphWorkerUnavailable(),
                    )
                else {
                    this.exitConfirmed = true
                    this.reject(
                        new RunnerRefused(),
                    )
                }

                return
            case 'failed':
                this.exitConfirmed = true
                this.reject(
                    this.failure(frame),
                )

                return
            case 'complete':
                this.exitConfirmed = true
                await this.complete(frame)
        }
    }

    private failure(frame: Record<string, unknown>): unknown {
        if (sequence(frame.sequence)) {
            const original = this.errors.get(frame.sequence)

            if (original)
                return original
        }

        return new Error(validAgentGraphFailureCode(frame.code) ? frame.code : 'CONVERSATION_GRAPH_WORKER_FAILED')
    }

    private async complete(frame: Record<string, unknown>): Promise<void> {
        const result = runResult(
            this.manifest,
            frame,
            this.inferenceResult,
        )

        if (!result) {
            this.reject(
                new Error('CONVERSATION_GRAPH_WORKER_FAILED'),
            )

            return
        }

        try {
            await this.runInOwnerScope(this.authority.assertCurrent)
            this.signal.throwIfAborted()
            this.outcome.resolve({
                ok: true,
                value: result,
            })
        } catch (error) {
            this.reject(error)
        }
    }

    private reject(error: unknown): void {
        this.outcome.resolve({
            ok: false,
            error,
        })
    }
}

export const createConversationAgentDriver = (
    connection: NatsConnection,
    select: ConversationRunnerSelector,
): ConversationAgentDriver & { inference: RunnerInferenceDispatcher } => {
    // A conversation records one remote attempt at a time.
    const pending = new Map<string, Promise<unknown>>()
    const dispatch = async (
        manifest: AgentManifest,
        invocation: ConversationRunScope,
        createAuthority: DispatchAuthorityFactory,
    ): Promise<AgentRunResult> => {
        const route = manifest.kind === 'agent'
            ? manifest.model.route
            : manifest.kind === 'inference'
                ? manifest.route
                : undefined

        const candidates = await select(
            invocation.authority.customerId,
            route,
            manifest.kind === 'inference' ? undefined : manifest.environment.isolation,
        )

        for (const runnerId of candidates) {
            if (
                invocation.environmentRunnerId
                && invocation.environmentRunnerId !== runnerId
            )
                continue

            try {
                return await new DispatchedRun(
                    connection,
                    conversationGraphScope(runnerId),
                    manifest,
                    invocation,
                    createAuthority,
                ).run()
            } catch (error) {
                if (!(error instanceof RunnerRefused))
                    throw error
            }
        }

        throw new ConversationGraphWorkerUnavailable()
    }
    const run = async (
        manifest: AgentManifest,
        invocation: ConversationRunScope,
        createAuthority: DispatchAuthorityFactory,
    ): Promise<AgentRunResult> => {
        const {
            key,
            customerId,
        } = invocation.authority
        const parent = servedRun.getStore()

        if (
            parent
            && parent.key === key
            && parent.customerId === customerId
        ) {
            try {
                return await new DispatchedRun(
                    connection,
                    parent.scope,
                    manifest,
                    invocation,
                    createAuthority,
                    parent,
                ).run()
            } catch (error) {
                throw error instanceof RunnerRefused ? new ConversationGraphWorkerUnavailable() : error
            }
        }

        const previous = pending.get(key)
        const current = (async () => {
            await previous?.catch(() => undefined)
            invocation.signal.throwIfAborted()

            return await dispatch(
                manifest,
                invocation,
                createAuthority,
            )
        })()
        pending.set(key, current)

        try {
            return await current
        } finally {
            if (pending.get(key) === current)
                pending.delete(key)
        }
    }

    return {
        graph: async (invocation, owner) => {
            const result = await run(
                describeConversationGraph(invocation, owner),
                invocation,
                graphAuthority(owner, invocation),
            )

            if (!('messages' in result))
                throw new Error('CONVERSATION_GRAPH_WORKER_FAILED')

            return result.messages
        },
        input: async (invocation, owner) => {
            const result = await run(
                describeConversationInput(invocation),
                invocation,
                graphAuthority(owner, invocation),
            )

            if (!('input' in result))
                throw new Error('CONVERSATION_GRAPH_WORKER_FAILED')

            return result.input
        },
        inference: async (
            manifest,
            invocation,
            authority,
        ) => {
            const result = await run(
                manifest,
                invocation,
                signal => ({
                    assertCurrent: authority.assertCurrent,
                    abandon: async () => void await authority.abandon?.(),
                    apply: async callback => {
                        const operation = callback.operation
                        const media = manifest.request.operation === 'media-workflow'
                        const check = media && operation === 'assert-current'

                        if (
                            !check
                            && !operation.startsWith('inference-')
                            && !(media && operation.startsWith('media-'))
                        )
                            throw new Error('MODEL_INFERENCE_CALLBACK_DENIED')

                        if (!isTerminalRunnerCallback(callback)) {
                            signal.throwIfAborted()
                            await authority.assertCurrent()
                            signal.throwIfAborted()
                        }

                        if (check)
                            return undefined

                        return await authority.apply(callback as RunnerInferenceCallback)
                    },
                }),
            )

            if (!('inference' in result))
                throw new Error('MODEL_INFERENCE_RESULT_INVALID')

            return result.inference
        },
    }
}
