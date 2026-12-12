import { setTimeout } from 'node:timers'
import {
    NATIVE_AGENT_TERMINAL_STATES,
    type NativeAgentObservationSource,
} from '@lixpi/agent-runtime/native-agent-observations'
import { nativeObject } from '@lixpi/agent-runtime/native-harness'
import {
    type ConversationNativeAgentObservation,
} from '@lixpi/constants'

type Context = {
    send: (batch: ConversationNativeAgentObservation[]) => Promise<unknown>
    phase: 'active' | 'held' | 'late'
    children: Set<string>
    single: boolean
}

const closedCodes = new Set([
    'CONVERSATION_ATTEMPT_OWNER_LOST',
    'CONVERSATION_DELIVERY_UNAVAILABLE',
    'CONVERSATION_ATTEMPT_CLOSED',
    'CONVERSATION_NATIVE_AGENT_LATE_UPDATE_UNAVAILABLE',
    'ACCOUNT_ADMISSION_DENIED',
    'CONVERSATION_WORKSPACE_ACCESS_DENIED',
])

export class NativeAgentObservationRelay {
    private context?: Context
    private pending?: Promise<void>
    private retry?: ReturnType<typeof setTimeout>
    private wakeRequested = false
    private readonly unsubscribe: () => void

    constructor(private readonly source: NativeAgentObservationSource) {
        this.unsubscribe = source.subscribe(this.wake)
    }

    begin = (send: Context['send']): void => {
        this.reset()
        this.context = {
            send,
            phase: 'active',
            children: new Set(),
            single: false,
        }
        this.wake()
    }

    hold = (): void => {
        if (this.context?.phase === 'active')
            this.context.phase = 'held'
    }

    seal = (): void => {
        if (this.context?.phase !== 'held')
            return

        this.context.phase = 'late'
        this.wake()
    }

    reset = (): void => {
        this.context = undefined
        this.stopRetry()
    }

    close = (): void => {
        this.reset()
        this.unsubscribe()
    }

    pendingLive = (): boolean => this.context?.phase === 'active' && this.source.pending() > 0

    flush = async (): Promise<void> => {
        this.wake()
        await this.pending
    }

    private stopRetry = (): void => {
        if (this.retry)
            clearTimeout(this.retry)

        this.retry = undefined
    }

    private wake = (): void => {
        this.wakeRequested = true

        if (
            !this.context
            || this.context.phase === 'held'
            || this.pending
            || this.retry
        )
            return

        this.pending = this.run(this.context)
    }

    private async run(context: Context): Promise<void> {
        try {
            this.wakeRequested = false
            await this.pump(context)
        } finally {
            this.pending = undefined

            if (this.wakeRequested)
                this.wake()
        }
    }

    private scheduleRetry = (): void => {
        this.retry = setTimeout(() => {
            this.retry = undefined
            this.wake()
        }, 200).unref()
    }

    private async pump(context: Context): Promise<void> {
        while (
            context === this.context
            && context.phase !== 'held'
        ) {
            const late = context.phase === 'late'
            const batch = this.source.take(
                context.single ? 1 : undefined,
                undefined,
                late ? entry => context.children.has(entry.nativeChildId)
                    && (entry.kind !== 'state' || NATIVE_AGENT_TERMINAL_STATES.has(entry.state)) : undefined,
            )

            if (!batch.length)
                return

            let reply: ReturnType<typeof nativeObject>

            try {
                reply = nativeObject(await context.send(batch))
            } catch {
                // Delivery can fail after the authenticated API commits a receipt.
            }

            if (typeof reply?.duplicate === 'boolean') {
                for (const entry of batch) {
                    if (entry.kind === 'state')
                        context.children.add(entry.nativeChildId)
                }

                context.single = false

                continue
            }

            if (context !== this.context) {
                this.source.restore(batch)

                return
            }

            const code = reply?.code ?? nativeObject(reply?.error)?.code

            if (
                typeof code !== 'string'
                || code === 'CONVERSATION_BUSY'
            ) {
                this.source.restore(batch)
                this.scheduleRetry()

                return
            }

            if (closedCodes.has(code)) {
                this.source.restore(batch)
                this.reset()

                return
            }

            if (batch.length > 1) {
                this.source.restore(batch)
                context.single = true
            } else
                this.source.omit(batch)
        }
    }
}
