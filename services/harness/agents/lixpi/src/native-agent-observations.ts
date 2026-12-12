import { createHash } from 'node:crypto'
import {
    CONVERSATION_NATIVE_AGENT_OBSERVATION_BATCH_LIMIT,
    CONVERSATION_NATIVE_AGENT_OBSERVATION_MAX_BYTES,
    CONVERSATION_NATIVE_REPLY_MAX_BYTES,
    type ConversationNativeAgentCoverage,
    type ConversationNativeAgentObservation,
    type ConversationNativeAgentState,
} from '@lixpi/constants'

type NativeAgentStateObservation = Extract<ConversationNativeAgentObservation, { kind: 'state' }>
type NativeAgentRecord = ConversationNativeAgentObservation extends infer Observation
    ? Observation extends ConversationNativeAgentObservation
        ? Omit<Observation, 'sourceEventId' | 'nativeChildId' | 'sequence' | 'historical'>
        : never
    : never

export type NativeAgentParent = {
    lineage: NativeAgentStateObservation['lineage']
    // Null names the verified native root. Lineage never changes after the
    // first verified link.
    parentNativeChildId: string | null
}

export type NativeAgentStateUpdate = {
    state: ConversationNativeAgentState
    label?: string
    coverage?: ConversationNativeAgentCoverage
}

// A runner reads observations from this source and reports them under an
// authoritative native turn. The source keeps a bounded backlog while no
// turn can accept them and records every omission as partial coverage.
export type NativeAgentObservationSource = {
    subscribe: (wake: () => void) => () => void
    take: (
        limit?: number,
        maxBytes?: number,
        eligible?: (observation: ConversationNativeAgentObservation) => boolean,
    ) => ConversationNativeAgentObservation[]
    restore: (observations: ConversationNativeAgentObservation[]) => void
    omit: (observations: ConversationNativeAgentObservation[]) => void
    pending: () => number
    activeChildren: (children?: ReadonlySet<string>) => number
}

type NativeAgentChild = NativeAgentParent & {
    state: ConversationNativeAgentState
    label?: string
    partial: boolean
    live: boolean
    rejections: number
    reportable: boolean
}

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/u
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu
const LABEL_BYTES = 160
const SUMMARY_BYTES = 4000
const QUEUED_DETAILS = 512
const QUEUED_BYTES = 4_000_000
const CHILD_LIMIT = 256
const SEEN_LIMIT = 8192
const PENDING_STATES_PER_CHILD = 2
const REJECTION_LIMIT = 2

export const NATIVE_AGENT_TERMINAL_STATES: ReadonlySet<ConversationNativeAgentState> = new Set([
    'completed',
    'failed',
    'stopped',
])

const digest = (parts: unknown[]): string => createHash('sha256').update(
    JSON.stringify(parts),
).digest('hex')

const clip = (
    value: string,
    bytes: number,
): {
    text: string
    truncated: boolean
} => {
    const clean = value.replace(CONTROL_CHARACTERS, ' ')
    const encoded = Buffer.from(clean)

    if (encoded.length <= bytes)
        return {
            text: clean,
            truncated: false,
        }

    let text = encoded.subarray(0, bytes).toString('utf8')

    while (Buffer.byteLength(text) > bytes)
        text = text.slice(0, -1)

    return {
        text: text.replace(/\uFFFD$/u, ''),
        truncated: true,
    }
}

// Visible single-line text for labels and tool names.
export const nativeAgentLine = (
    value: unknown,
    bytes = LABEL_BYTES,
): string | undefined => {
    if (typeof value !== 'string')
        return undefined

    const text = clip(
        value.replace(/[\r\n]+/gu, ' ').trim(),
        bytes,
    ).text.trim()

    return text || undefined
}

const byteSize = (observation: ConversationNativeAgentObservation): number => Buffer.byteLength(
    JSON.stringify(observation),
)

// Adapters record what a harness exposes about its own subagents. Each child
// is introduced by a state observation before any of its details, event IDs
// come from the native event and its content so retries and history imports
// deduplicate, and every dropped detail leaves the child partial.
export class NativeAgentObservationLog implements NativeAgentObservationSource {
    private readonly queue: ConversationNativeAgentObservation[] = []
    private readonly children = new Map<string, NativeAgentChild>()
    private readonly seen = new Set<string>()
    private readonly stateEvents = new Set<string>()
    private readonly unresolvedWork = new Set<string>()
    private readonly wakes = new Set<() => void>()
    private scope?: string
    private uncertain = false
    private sequence = 0
    private attempts = 0
    private fenced = 0
    private queuedDetails = 0
    private queuedBytes = 0
    private closed = false

    constructor(private readonly origin: 'codex' | 'claude') {}

    // Provider IDs that are not Lixpi tokens are hashed within the root
    // session, so two roots never share a derived child identity.
    bind = (scope: string): void => {
        if (
            !scope
            || (this.scope && this.scope !== scope)
        )
            throw new Error('The native observation root cannot change.')

        this.scope = scope
    }

    markUncertain = (): void => {
        if (this.uncertain)
            return

        this.uncertain = true
        this.wake()
    }

    hold = (work: string): void => {
        if (this.unresolvedWork.size >= CHILD_LIMIT)
            this.markUncertain()
        else
            this.unresolvedWork.add(work)

        this.wake()
    }

    release = (work: string): void => {
        if (this.unresolvedWork.delete(work))
            this.wake()
    }

    childId = (providerId: string): string =>
        (TOKEN.test(providerId) ? providerId : `${this.origin}.${digest([this.scope, providerId]).slice(0, 48)}`)

    has = (childId: string): boolean => this.children.get(childId)?.reportable === true

    stateOf = (childId: string): ConversationNativeAgentState | undefined => this.children.get(childId)?.state

    announce = (
        childId: string,
        parent: NativeAgentParent,
        update: NativeAgentStateUpdate,
        eventKey: string,
        historical = false,
    ): boolean => {
        if (
            this.closed
            || !this.scope
        )
            return false

        if (!this.children.has(childId)) {
            if (
                this.children.size >= CHILD_LIMIT
                || (parent.parentNativeChildId !== null && !this.children.has(parent.parentNativeChildId))
            ) {
                if (
                    !historical
                    || !NATIVE_AGENT_TERMINAL_STATES.has(update.state)
                )
                    this.markUncertain()

                return false
            }

            this.children.set(
                childId,
                {
                    lineage: parent.lineage,
                    parentNativeChildId: parent.parentNativeChildId,
                    state: update.state,
                    partial: false,
                    live: false,
                    rejections: 0,
                    reportable: true,
                },
            )
        }

        this.update(
            childId,
            update,
            eventKey,
            historical,
        )

        return true
    }

    update = (
        childId: string,
        update: NativeAgentStateUpdate,
        eventKey: string,
        historical = false,
    ): void => {
        const child = this.children.get(childId)

        if (
            !child
            || this.closed
        )
            return

        const label = nativeAgentLine(update.label)
        const stateEvent = digest([childId, eventKey, update.state])

        if (this.stateEvents.has(stateEvent))
            return

        if (this.stateEvents.size >= SEEN_LIMIT) {
            this.markUncertain()

            return
        }

        this.stateEvents.add(stateEvent)

        if (!historical) {
            child.state = update.state
            child.live = true
        } else if (!child.live)
            child.state = update.state

        if (label)
            child.label = label

        if (!child.reportable) {
            this.wake()

            return
        }

        this.push(
            childId,
            this.stateRecord(
                child,
                update.state,
                update.coverage,
            ),
            eventKey,
            historical,
        )
    }

    message = (
        childId: string,
        role: 'delegated-instruction' | 'assistant',
        value: unknown,
        eventKey?: string,
        historical = false,
    ): void => {
        if (
            typeof value !== 'string'
            || !value.trim()
            || !this.has(childId)
        )
            return

        const {
            text,
            truncated,
        } = clip(value, CONVERSATION_NATIVE_REPLY_MAX_BYTES)

        if (!text.trim())
            return

        this.push(
            childId,
            {
                kind: 'message',
                role,
                text,
                ...(truncated && { truncated: true as const }),
            },
            eventKey ?? `message:${role}:${digest([text])}`,
            historical,
        )
    }

    tool = (
        childId: string,
        nameValue: unknown,
        details: {
            state?: ConversationNativeAgentState
            summary?: unknown
        },
        eventKey?: string,
        historical = false,
    ): void => {
        const name = nativeAgentLine(nameValue)

        if (
            !name
            || !this.has(childId)
        )
            return

        const clipped = typeof details.summary === 'string' ? clip(details.summary, SUMMARY_BYTES) : undefined
        const summary = clipped?.text.trim() ? clipped : undefined

        this.push(
            childId,
            {
                kind: 'tool',
                name,
                ...(details.state && { state: details.state }),
                ...(summary && { summary: summary.text }),
                ...(summary?.truncated && { truncated: true as const }),
            },
            eventKey ?? `tool:${name}:${digest([summary?.text])}`,
            historical,
        )
    }

    // A gap in the visible activity keeps the child partial from then on.
    markPartial = (childId: string): void => {
        const child = this.children.get(childId)

        if (
            !child?.reportable
            || this.closed
        )
            return

        child.partial = true
        const index = this.queue.findLastIndex(entry => entry.kind === 'state' && entry.nativeChildId === childId)
        const queued = index >= 0 ? this.queue[index] : undefined

        if (queued?.kind === 'state') {
            if (queued.coverage === 'reported') {
                const rewritten = this.rewrite(queued, { coverage: 'partial' })
                this.count(queued, -1)
                this.queue[index] = rewritten
                this.count(rewritten, 1)
            }

            return
        }

        this.push(
            childId,
            this.stateRecord(
                child,
                child.state,
                'partial',
            ),
            `partial:${child.state}`,
            !child.live,
        )
    }

    // Each authoritative attempt reports only what was recorded for it. The
    // first attempt keeps records made before any attempt, such as resumed
    // history. A later attempt discards records left from earlier ones and
    // reintroduces each affected child with partial coverage. A
    // reintroduction is always historical, because it replays known state
    // and is not new work in the attempt. Unresolved work and child state
    // are kept.
    fence = (): void => {
        if (
            this.closed
            || this.attempts++ === 0
        )
            return

        this.fenced = this.sequence
        const affected = new Set(
            this.queue.map(observation => observation.nativeChildId),
        )
        this.queue.splice(0)
        this.queuedDetails = 0
        this.queuedBytes = 0

        for (const childId of affected) {
            const child = this.children.get(childId)

            if (!child?.reportable)
                continue

            child.partial = true
            this.push(
                childId,
                this.stateRecord(
                    child,
                    child.state,
                    'partial',
                ),
                `fence:${this.fenced}:${child.state}`,
                true,
            )
        }
    }

    subscribe = (wake: () => void): (() => void) => {
        this.wakes.add(wake)

        return () => void this.wakes.delete(wake)
    }

    take = (
        limit = CONVERSATION_NATIVE_AGENT_OBSERVATION_BATCH_LIMIT,
        maxBytes = CONVERSATION_NATIVE_AGENT_OBSERVATION_MAX_BYTES,
        eligible?: (observation: ConversationNativeAgentObservation) => boolean,
    ): ConversationNativeAgentObservation[] => {
        const batch: ConversationNativeAgentObservation[] = []
        let index = 0

        while (
            index < this.queue.length
            && batch.length < limit
        ) {
            const next = this.queue[index]

            if (
                eligible
                && !eligible(next)
            ) {
                index++

                continue
            }

            if (Buffer.byteLength(
                JSON.stringify([...batch, next]),
            ) > maxBytes)
                break

            batch.push(next)
            this.remove(index)
        }

        return batch
    }

    restore = (observations: ConversationNativeAgentObservation[]): void => {
        for (const observation of observations.toReversed()) {
            const child = this.children.get(observation.nativeChildId)

            if (!child)
                continue

            if (observation.sequence <= this.fenced) {
                child.partial = true

                continue
            }

            this.queue.unshift(observation)
            this.count(observation, 1)
        }

        this.enforceBounds()
    }

    // The backend refused these observations permanently. A refused state is
    // retried with partial coverage at its original position a limited
    // number of times before the child is dropped.
    omit = (observations: ConversationNativeAgentObservation[]): void => {
        for (const observation of observations) {
            const child = this.children.get(observation.nativeChildId)

            if (!child)
                continue

            if (observation.sequence <= this.fenced) {
                child.partial = true

                continue
            }

            if (observation.kind !== 'state') {
                this.markPartial(observation.nativeChildId)

                continue
            }

            child.rejections++
            child.partial = true

            if (child.rejections > REJECTION_LIMIT) {
                child.reportable = false
                this.discardQueued(observation.nativeChildId)

                continue
            }

            const retry = this.rewrite(
                observation,
                { coverage: observation.coverage === 'unavailable' ? 'unavailable' : 'partial' },
                `rejected:${child.rejections}`,
            )
            this.queue.unshift(retry)
            this.count(retry, 1)
        }

        this.enforceBounds()
        this.wake()
    }

    pending = (): number => this.queue.length

    // Children with live evidence that are not known to have finished.
    // Unknown live children count, because nothing shows that they stopped.
    activeChildren = (children?: ReadonlySet<string>): number => {
        let active = this.unresolvedWork.size + Number(this.uncertain)

        for (const [childId, child] of this.children) {
            if (
                child.live
                && !NATIVE_AGENT_TERMINAL_STATES.has(child.state)
                && (!children || children.has(childId))
            )
                active++
        }

        return active
    }

    close = (): void => {
        this.closed = true
        this.wakes.clear()
    }

    private stateRecord = (
        child: NativeAgentChild,
        state: ConversationNativeAgentState,
        coverage: ConversationNativeAgentCoverage = 'reported',
    ): NativeAgentRecord => ({
        kind: 'state',
        lineage: child.lineage,
        parentNativeChildId: child.parentNativeChildId,
        state,
        ...(child.label && { label: child.label }),
        coverage: coverage === 'reported'
            && child.partial
            ? 'partial'
            : coverage,
    })

    private sourceEventId = (
        childId: string,
        eventKey: string,
        record: NativeAgentRecord,
    ): string => `${this.origin}.${digest([this.scope, childId, eventKey, record]).slice(0, 48)}`

    private rewrite = (
        observation: ConversationNativeAgentObservation,
        changes: Partial<Pick<NativeAgentStateObservation, 'coverage'>>,
        eventKey = 'coverage',
    ): ConversationNativeAgentObservation => {
        const {
            sourceEventId,
            nativeChildId,
            sequence,
            historical,
            ...record
        } = {
            ...observation,
            ...changes,
        } as ConversationNativeAgentObservation

        return {
            sourceEventId: this.sourceEventId(
                nativeChildId,
                `${sourceEventId}:${eventKey}`,
                record as NativeAgentRecord,
            ),
            nativeChildId,
            sequence,
            ...(historical && { historical }),
            ...record,
        } as ConversationNativeAgentObservation
    }

    private push = (
        childId: string,
        record: NativeAgentRecord,
        eventKey: string,
        historical: boolean,
    ): void => {
        if (this.closed)
            return

        const sourceEventId = this.sourceEventId(
            childId,
            eventKey,
            record,
        )

        if (this.seen.has(sourceEventId))
            return

        this.seen.add(sourceEventId)

        if (this.seen.size > SEEN_LIMIT)
            this.seen.delete(this.seen.values().next().value!)

        const observation = {
            sourceEventId,
            nativeChildId: childId,
            sequence: ++this.sequence,
            ...(historical && { historical: true as const }),
            ...record,
        } as ConversationNativeAgentObservation

        if (observation.kind === 'state')
            this.coalesceStates(childId)

        this.queue.push(observation)
        this.count(observation, 1)
        this.enforceBounds()
        this.wake()
    }

    // Keep the first queued state, which may introduce the child, and the
    // newest one. Intermediate transitions are summaries and can be merged.
    private coalesceStates = (childId: string): void => {
        const queued = this.queue.flatMap(
            (entry, index) => entry.kind === 'state'
                && entry.nativeChildId === childId
                ? [index]
                : [],
        )

        if (queued.length >= PENDING_STATES_PER_CHILD)
            this.remove(queued.at(-1)!)
    }

    private enforceBounds = (): void => {
        while (
            this.queuedDetails > QUEUED_DETAILS
            || this.queuedBytes > QUEUED_BYTES
        ) {
            const index = this.queue.findIndex(entry => entry.kind !== 'state')

            if (index < 0)
                return

            const [evicted] = this.remove(index)
            this.markPartial(evicted.nativeChildId)
        }
    }

    private discardQueued = (childId: string): void => {
        for (let index = this.queue.length - 1; index >= 0; index--) {
            if (this.queue[index].nativeChildId === childId)
                this.remove(index)
        }
    }

    private remove = (index: number): ConversationNativeAgentObservation[] => {
        const removed = this.queue.splice(index, 1)

        for (const observation of removed)
            this.count(observation, -1)

        return removed
    }

    private count = (
        observation: ConversationNativeAgentObservation,
        direction: 1 | -1,
    ): void => {
        if (observation.kind !== 'state')
            this.queuedDetails += direction

        this.queuedBytes += direction * byteSize(observation)
    }

    private wake = (): void => {
        for (const wake of this.wakes)
            wake()
    }
}
