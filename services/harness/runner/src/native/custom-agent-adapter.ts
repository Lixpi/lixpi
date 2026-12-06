import { randomUUID } from 'node:crypto'
import {
    type AgentOrchestrationAuthMode,
} from '@lixpi/constants'
import {
    nativeIdentifier,
    nativeObject,
    type NativeHarness,
    type NativeHarnessSession,
    type NativeJsonLines,
    type NativeMessage,
    type NativeTurn,
    type NativeTurnResult,
} from '@lixpi/agent-runtime/native-harness'

const REQUEST_TIMEOUT_MS = 10_000
const MAX_TEXT_SIZE = 16_000
const operations = new Set([
    'prompt',
    'steer',
    'interrupt',
    'mcp',
])
const rejected = () => new Error('The custom participant adapter did not confirm the request.')

type Request = {
    result: PromiseWithResolvers<NativeMessage>
    timeout: ReturnType<typeof setTimeout>
}

export class CustomAgentAdapter implements NativeHarness {
    private requests = new Map<number, Request>()
    private nextId = 0
    private session?: NativeHarnessSession
    private active?: {
        turnId: string
        completion: PromiseWithResolvers<NativeTurnResult>
    }
    private closed = false

    constructor(
        private readonly connection: NativeJsonLines,
        private readonly authMode: Exclude<AgentOrchestrationAuthMode, 'lixpi-metered'>,
        private readonly mcp: boolean,
    ) {
        void this.read()
    }

    prepare = async (resumeHandle?: string): Promise<NativeHarnessSession> => {
        if (this.session)
            throw rejected()

        try {
            const response = await this.request(
                'hello',
                {
                    authMode: this.authMode,
                    ...(resumeHandle && { resumeHandle }),
                },
            )
            const handle = nativeIdentifier(response.resumeHandle)
            const modelId = nativeIdentifier(response.modelId)
            const negotiated = response.operations

            if (
                response.authMode !== this.authMode
                || !handle
                || (resumeHandle !== undefined && handle !== resumeHandle)
                || (response.modelId !== undefined && !modelId)
                || !Array.isArray(negotiated)
                || !negotiated.includes('prompt')
                || negotiated.some(operation => !operations.has(operation))
                || new Set(negotiated).size !== negotiated.length
                || (!this.mcp && negotiated.includes('mcp'))
            )
                throw rejected()

            this.session = {
                ...(modelId && { modelId }),
                resumeHandle: handle,
                operations: [...operations].filter(operation => negotiated.includes(operation)),
            }

            return this.session
        } catch (error) {
            this.close()

            throw error
        }
    }

    start = async (text: string): Promise<NativeTurn> => {
        if (
            !this.session
            || this.active
        )
            throw rejected()

        const turnId = randomUUID()
        const completion = Promise.withResolvers<NativeTurnResult>()
        this.active = {
            turnId,
            completion,
        }

        try {
            await this.turnRequest(
                'start',
                turnId,
                { text },
            )

            return {
                turnId,
                result: completion.promise,
            }
        } catch (error) {
            this.close()

            throw error
        }
    }

    steer = async (
        turnId: string,
        text: string,
    ): Promise<void> => this.signal(
        'steer',
        turnId,
        { text },
    )

    interrupt = async (turnId: string): Promise<void> => this.signal('interrupt', turnId)

    private signal = async (
        method: 'steer' | 'interrupt',
        turnId: string,
        params?: NativeMessage,
    ): Promise<void> => {
        if (
            this.active?.turnId !== turnId
            || !this.session?.operations.includes(method)
        )
            throw rejected()

        await this.turnRequest(
            method,
            turnId,
            params,
        )
    }

    private turnRequest = async (
        method: string,
        turnId: string,
        params?: NativeMessage,
    ): Promise<void> => {
        const reply = await this.request(
            method,
            {
                turnId,
                ...params,
            },
        )

        if (
            reply.turnId !== turnId
            || reply.accepted !== true
        )
            throw rejected()
    }

    private request = async (
        method: string,
        params: NativeMessage,
    ): Promise<NativeMessage> => {
        if (this.closed)
            throw rejected()

        const id = ++this.nextId
        const result = Promise.withResolvers<NativeMessage>()
        const timeout = setTimeout(this.close, REQUEST_TIMEOUT_MS)
        timeout.unref()
        this.requests.set(
            id,
            {
                result,
                timeout,
            },
        )

        try {
            await Promise.all([this.connection.send({
                protocolVersion: 1,
                id,
                method,
                params,
            }), result.promise])

            return await result.promise
        } catch (error) {
            this.close()

            throw error
        }
    }

    private read = async (): Promise<void> => {
        try {
            while (!this.closed) {
                const frame = await this.connection.next()

                if (
                    !frame
                    || frame.protocolVersion !== 1
                )
                    break

                if (typeof frame.id === 'number') {
                    const pending = this.requests.get(frame.id)
                    const result = nativeObject(frame.result)

                    if (
                        !pending
                        || !result
                    )
                        break

                    clearTimeout(pending.timeout)
                    this.requests.delete(frame.id)
                    pending.result.resolve(result)
                } else if (!this.finish(frame))
                    break
            }
        } catch {
            // A failed transport cannot leave a native turn in flight locally.
        } finally {
            this.close()
        }
    }

    private finish = (frame: NativeMessage): boolean => {
        const active = this.active
        const {
            outcome,
            text,
        } = frame
        const quota = nativeObject(frame.providerQuota)
        const resetsAt = quota?.resetsAt

        if (
            frame.kind !== 'turn-finished'
            || !active
            || frame.turnId !== active.turnId
            || (outcome !== 'completed' && outcome !== 'failed' && outcome !== 'interrupted')
            || typeof text !== 'string'
            || text.length > MAX_TEXT_SIZE
            || (frame.providerQuota !== undefined
                && (!quota
                    || outcome === 'completed'
                    || Object.keys(quota).some(key => key !== 'resetsAt')
                    || (resetsAt !== undefined
                        && (typeof resetsAt !== 'number' || !Number.isSafeInteger(resetsAt) || resetsAt <= 0))))
        )
            return false

        this.active = undefined
        active.completion.resolve({
            outcome,
            text,
            ...(quota && { providerQuota: typeof resetsAt === 'number' ? { resetsAt } : {} }),
        })

        return true
    }

    isAvailable = (): boolean => !this.closed && this.session !== undefined

    close = (): void => {
        if (this.closed)
            return

        this.closed = true
        this.connection.close()

        for (const {
            timeout,
            result,
        } of this.requests.values()) {
            clearTimeout(timeout)
            result.reject(
                rejected(),
            )
        }

        this.requests.clear()
        this.active?.completion.resolve({
            outcome: 'outcome-unknown',
            text: '',
        })
        this.active = undefined
    }
}
