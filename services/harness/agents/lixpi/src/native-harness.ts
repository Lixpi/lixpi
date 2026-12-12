import {
    type ConversationNativeDelegation,
    type ConversationPendingApproval,
} from '@lixpi/constants'
import {
    type NativeAgentObservationSource,
} from './native-agent-observations.ts'

export type NativeApproval = Pick<ConversationPendingApproval, 'kind' | 'preview'> & { signal: AbortSignal }
export type NativeClarification = {
    key: string
    text: string
    signal: AbortSignal
}

export type NativeMessage = Record<string, unknown>

export type NativeJsonLines = {
    next: () => Promise<NativeMessage | null>
    send: (message: NativeMessage) => Promise<void>
    sendText: (text: string) => Promise<void>
    endInput: () => void
    closeGracefully?: () => Promise<boolean>
    close: () => void
}

export type NativeHarnessSession = {
    modelId?: string
    reasoningEffort?: string
    resumeHandle: string
    operations: readonly string[]
    // The control and observation support the harness reports for its own
    // subagents, and the mode applied to this process when it is known.
    nativeDelegation?: ConversationNativeDelegation
}

export type NativeTurnResult = {
    outcome: 'completed' | 'failed' | 'interrupted' | 'outcome-unknown'
    text: string
    providerQuota?: { resetsAt?: number }
}

export const nativeQuotaResetAt = (value: unknown): number | undefined => typeof value === 'number'
    && value > 0
    && Number.isSafeInteger(value * 1000)
    ? value * 1000
    : undefined

export type NativeTurn = {
    turnId: string
    result: Promise<NativeTurnResult>
}

export type NativePreparationStage = 'authentication' | 'handshake'

export type NativeHarness = {
    prepare: (
        resumeHandle?: string,
        reportStage?: (stage: NativePreparationStage) => void,
    ) => Promise<NativeHarnessSession>
    start: (
        text: string,
        onText?: (delta: string) => void,
    ) => Promise<NativeTurn>
    interrupt?: (turnId: string) => Promise<void>
    steer?: (
        turnId: string,
        text: string,
    ) => Promise<void>
    // Observational activity of the harness's own subagents. It never
    // carries hidden reasoning or Lixpi participant authority.
    agentObservations?: NativeAgentObservationSource
    isAvailable: () => boolean
    closeGracefully?: () => Promise<boolean>
    close: () => void
}

export const nativeObject = (value: unknown): NativeMessage | undefined => value
    && typeof value === 'object'
    && !Array.isArray(value)
    ? value as NativeMessage
    : undefined

export const nativeIdentifier = (value: unknown): string | undefined => typeof value === 'string'
    && value.trim().length > 0
    && Buffer.byteLength(value) <= 256
    ? value
    : undefined
