import {
    clearTimeout,
    setTimeout,
} from 'node:timers'
import {
    NATIVE_AGENT_TERMINAL_STATES,
    NativeAgentObservationLog,
} from '@lixpi/agent-runtime/native-agent-observations'
import {
    nativeIdentifier,
    nativeObject,
    type NativeMessage,
} from '@lixpi/agent-runtime/native-harness'
import {
    type ConversationNativeAgentState,
} from '@lixpi/constants'

const nativeState = (value: unknown): ConversationNativeAgentState => {
    switch (value) {
        case 'pendingInit':
        case 'inProgress':
        case 'running':
            return 'running'
        case 'completed':
            return 'completed'
        case 'errored':
        case 'failed':
            return 'failed'
        case 'interrupted':
        case 'shutdown':
            return 'stopped'
        default:
            return 'unknown'
    }
}

const visibleTools = new Set([
    'commandExecution',
    'fileChange',
    'mcpToolCall',
    'dynamicToolCall',
    'webSearch',
    'imageView',
    'imageGeneration',
])

const CANDIDATE_LIMIT = 32
const CANDIDATE_EVENTS = 64
const WORK_LIMIT = 64
const SEEN_TURNS = 64
const SETTLED_LIMIT = 1024
const READ_ATTEMPTS = 3
const READ_RETRY_MS = 100

const bufferedMethods = new Set([
    'item/started',
    'item/completed',
    'turn/started',
    'turn/completed',
])

type NativeRequest = (
    method: 'thread/items/list' | 'thread/read' | 'thread/turns/list',
    params: NativeMessage,
) => Promise<NativeMessage>

type BufferedEvent = {
    method: string
    params: unknown
}

// A thread that a verified thread reported, waiting for its exact metadata.
type Candidate = {
    emitter: string
    label: unknown
    historical: boolean
    events: BufferedEvent[]
    overflow: boolean
    attempts: number
    reading: boolean
}

// Child work reported during one root turn. Only child turns that carry
// that root turn and were not known when it was reported can settle it.
type ChildWork = {
    id: number
    agent: string
    rootTurn: string
    source: string
    baseline: ReadonlySet<string>
    turns: Set<string>
    settled: number
    reported: boolean
}

type FinishingTurn = {
    agent: string
    turnId: string
    status: unknown
}

const rememberBounded = (
    values: Set<string>,
    value: string,
    limit: number,
): void => {
    values.delete(value)
    values.add(value)

    if (values.size > limit)
        values.delete(values.values().next().value!)
}

export class CodexNativeAgents {
    readonly log = new NativeAgentObservationLog('codex')
    private readonly children = new Map<string, string>()
    private readonly turns = new Map<string, string>()
    private readonly history = new Set<string>()
    // Children proved by exact thread metadata. Their turns name the root
    // turn that caused them, so their events are attributed by turn.
    private readonly rooted = new Set<string>()
    private readonly resumed = new Set<string>()
    private readonly candidates = new Map<string, Candidate>()
    private readonly work = new Map<number, ChildWork>()
    private readonly sources = new Set<string>()
    private readonly owners = new Map<string, number>()
    private readonly finishing = new Map<string, FinishingTurn>()
    private readonly settledTurns = new Set<string>()
    private readonly seenTurns = new Map<string, Set<string>>()
    private readonly reconciling = new Set<string>()
    private readonly rerun = new Set<string>()
    private readonly failures = new Map<string, number>()
    private readonly retries = new Map<string, ReturnType<typeof setTimeout>>()
    private nextWork = 0
    private reading = false
    private closed = false
    private root?: string
    private rootTurn?: string

    constructor(private readonly request: NativeRequest) {}

    bind = (
        root: string,
        resumed: boolean,
    ): void => {
        this.log.bind(root)
        this.root = root

        if (resumed)
            this.replay(root)
    }

    // A confirmed root turn starts a new attempt. Records still queued from
    // an earlier attempt are fenced, while held child work stays held.
    begin = (turnId: string): void => {
        this.rootTurn = turnId
        this.log.fence()
    }

    observe = (
        method: unknown,
        value: unknown,
    ): void => {
        const params = nativeObject(value)

        if (
            !params
            || !this.root
            || this.closed
        )
            return

        if (method === 'thread/started') {
            const thread = nativeObject(params.thread)
            const id = nativeIdentifier(thread?.id)
            const parent = nativeIdentifier(thread?.parentThreadId)

            if (
                id
                && parent
            )
                this.link(
                    id,
                    parent,
                    thread?.agentNickname,
                    false,
                )

            return
        }

        const threadId = nativeIdentifier(params.threadId)

        if (
            !threadId
            || (threadId !== this.root && !this.children.has(threadId))
        ) {
            const candidate = threadId ? this.candidates.get(threadId) : undefined

            if (candidate)
                this.buffer(
                    candidate,
                    method,
                    params,
                )

            return
        }

        const itemTurn = nativeIdentifier(params.turnId)
        const rooted = this.rooted.has(threadId)

        if (
            method === 'item/started'
            || method === 'item/completed'
        ) {
            const item = nativeObject(params.item)

            // A proved child's item counts only inside a child turn that is
            // attributed to unsettled root work.
            if (
                item
                && (!rooted || (itemTurn !== undefined && this.owners.has(`${threadId}:${itemTurn}`)))
            )
                this.item(
                    threadId,
                    item,
                    method === 'item/completed',
                    false,
                    itemTurn,
                )
        }

        if (rooted) {
            this.childTurn(
                threadId,
                method,
                params,
            )

            return
        }

        const child = this.children.get(threadId)
        const turn = nativeObject(params.turn)
        const turnId = nativeIdentifier(turn?.id)

        if (
            !child
            || !turnId
        )
            return

        const work = `turn:${threadId}:${turnId}`

        if (method === 'turn/started') {
            this.log.hold(work)
            this.turns.set(threadId, turnId)
            this.log.update(
                child,
                {
                    state: 'running',
                    coverage: 'partial',
                },
                `turn:${turnId}:start`,
            )
        }

        if (method !== 'turn/completed')
            return

        this.log.release(work)

        if (
            !this.turns.has(threadId)
            || this.turns.get(threadId) === turnId
        ) {
            this.turns.delete(threadId)
            this.log.update(
                child,
                {
                    state: nativeState(turn?.status),
                    coverage: 'partial',
                },
                `turn:${turnId}:end`,
            )
        }
    }

    private link = (
        id: string,
        parent: string,
        label: unknown,
        historical: boolean,
        state: ConversationNativeAgentState = 'unknown',
    ): string | undefined => {
        if (
            !this.root
            || id === this.root
            || id === parent
        )
            return undefined

        const known = this.children.get(id)

        if (known)
            return known

        const parentId = parent === this.root ? null : this.children.get(parent)

        if (parentId === undefined)
            return undefined

        const child = this.log.childId(id)

        if (!this.log.announce(
            child,
            {
                lineage: 'verified-parent',
                parentNativeChildId: parentId,
            },
            {
                state,
                coverage: 'partial',
                ...(typeof label === 'string' && { label }),
            },
            `thread:${id}`,
            historical,
        ))
            return undefined

        this.children.set(id, child)
        this.log.release(`unlinked:${id}`)

        if (this.rooted.has(id)) {
            this.reconcile(id)

            return child
        }

        // A legacy child is tracked through its own turn events.
        this.candidates.delete(id)

        for (const [key, work] of this.work) {
            if (work.agent !== id)
                continue

            this.work.delete(key)
            this.log.release(`child-work:${key}`)
        }

        this.replay(id)

        return child
    }

    private item = (
        threadId: string,
        item: NativeMessage,
        complete: boolean,
        historical: boolean,
        turnId?: string,
    ): void => {
        const id = nativeIdentifier(item.id)

        if (!id)
            return

        const event = `${threadId}:${id}:${complete ? 'end' : 'start'}`

        if (item.type === 'collabAgentToolCall') {
            if (item.senderThreadId === threadId)
                this.collaboration(
                    threadId,
                    item,
                    id,
                    event,
                    complete,
                    historical,
                )

            return
        }

        if (item.type === 'subAgentActivity') {
            this.activity(
                threadId,
                item,
                historical,
                `${threadId}:${id}:activity`,
                turnId,
            )

            return
        }

        const child = this.children.get(threadId)

        if (
            !child
            || !complete
        )
            return

        if (item.type === 'agentMessage')
            this.log.message(
                child,
                'assistant',
                item.text,
                event,
                historical,
            )

        if (
            item.type === 'userMessage'
            && Array.isArray(item.content)
        ) {
            const text = item.content.flatMap(part => {
                const entry = nativeObject(part)

                return entry?.type === 'text'
                    && typeof entry.text === 'string'
                    ? [entry.text]
                    : []
            }).join('\n')
            this.log.message(
                child,
                'delegated-instruction',
                text,
                event,
                historical,
            )
        }

        if (
            typeof item.type === 'string'
            && visibleTools.has(item.type)
        )
            this.log.tool(
                child,
                item.tool ?? item.type,
                { state: nativeState(item.status) },
                event,
                historical,
            )
    }

    private collaboration = (
        thread: string,
        item: NativeMessage,
        id: string,
        event: string,
        complete: boolean,
        historical: boolean,
    ): void => {
        const receivers = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.flatMap(value => nativeIdentifier(value) ?? []) : []
        const states = nativeObject(item.agentsStates)
        const spawn = item.tool === 'spawnAgent'
        const work = `spawn:${thread}:${id}`

        if (
            spawn
            && !historical
        ) {
            if (
                receivers.length
                || (complete && (item.status === 'failed' || item.status === 'interrupted'))
            )
                this.log.release(work)
            else
                this.log.hold(work)
        }

        for (const receiver of receivers) {
            const child = spawn ? this.link(
                receiver,
                thread,
                undefined,
                historical,
            ) : this.children.get(receiver)

            if (!child)
                continue

            const agent = nativeObject(states?.[receiver])
            const state = nativeState(agent?.status)

            if (
                agent
                || (spawn && !historical)
            )
                this.log.update(
                    child,
                    {
                        state,
                        coverage: 'partial',
                    },
                    `${event}:state`,
                    historical,
                )

            if (spawn)
                this.log.message(
                    child,
                    'delegated-instruction',
                    item.prompt,
                    `${thread}:${id}:prompt`,
                    historical,
                )

            if (
                state === 'completed'
                || state === 'failed'
            )
                this.log.message(
                    child,
                    'assistant',
                    agent?.message,
                    `${event}:result`,
                    historical,
                )
        }
    }

    private activity = (
        thread: string,
        item: NativeMessage,
        historical: boolean,
        event: string,
        turnId?: string,
    ): void => {
        const agent = nativeIdentifier(item.agentThreadId)

        if (
            !agent
            || agent === this.root
            || agent === thread
        )
            return

        const known = this.children.get(agent)

        if (
            known
            && !this.rooted.has(agent)
        ) {
            const next = item.kind === 'started'
                ? 'running'
                : item.kind === 'completed'
                    ? 'completed'
                    : item.kind === 'interrupted'
                        ? 'stopped'
                        : undefined

            if (next)
                this.log.update(
                    known,
                    {
                        state: next,
                        coverage: 'partial',
                    },
                    event,
                    historical,
                )

            return
        }

        // History rebuilds the earlier tree without granting live work.
        if (historical) {
            if (!known)
                this.candidate(
                    agent,
                    thread,
                    item.agentPath,
                    true,
                )

            return
        }

        // A completed activity arrives before the child's own final turn
        // status, so only that status can close the work.
        if (
            item.kind !== 'started'
            && item.kind !== 'interacted'
        )
            return

        const rootTurn = this.reportTurn(thread, turnId)

        if (
            !rootTurn
            || !this.open(
                agent,
                rootTurn,
                event,
            )
        )
            return

        if (known)
            this.reconcile(agent)
        else
            this.candidate(
                agent,
                thread,
                item.agentPath,
                false,
            )
    }

    // A root report counts only in the confirmed root turn. A child report
    // counts only in a child turn already attributed to unsettled root work.
    private reportTurn = (
        thread: string,
        turnId?: string,
    ): string | undefined => {
        if (!turnId)
            return undefined

        if (thread === this.root)
            return turnId === this.rootTurn ? turnId : undefined

        const owner = this.owners.get(`${thread}:${turnId}`)

        return owner === undefined ? undefined : this.work.get(owner)?.rootTurn
    }

    private open = (
        agent: string,
        rootTurn: string,
        source: string,
    ): ChildWork | undefined => {
        if (this.sources.has(source)) {
            for (const work of this.work.values()) {
                if (work.source === source)
                    return work
            }

            return undefined
        }

        if (this.work.size >= WORK_LIMIT) {
            this.log.markUncertain()

            return undefined
        }

        rememberBounded(
            this.sources,
            source,
            SETTLED_LIMIT,
        )
        const work: ChildWork = {
            id: ++this.nextWork,
            agent,
            rootTurn,
            source,
            baseline: new Set(
                this.seenTurns.get(agent),
            ),
            turns: new Set(),
            settled: 0,
            reported: false,
        }
        this.work.set(work.id, work)
        this.log.hold(`child-work:${work.id}`)

        return work
    }

    // Attributes one exact child turn to reported work. A turn that was
    // already known or settled when the work was reported never settles it.
    private match = (
        agent: string,
        turnId: string,
        rootTurn: string,
        live: boolean,
    ): ChildWork | undefined => {
        const key = `${agent}:${turnId}`
        const owner = this.owners.get(key)

        if (owner !== undefined)
            return this.work.get(owner)

        if (this.settledTurns.has(key))
            return undefined

        let match: ChildWork | undefined

        for (const work of this.work.values()) {
            if (
                work.agent !== agent
                || work.rootTurn !== rootTurn
                || work.baseline.has(turnId)
            )
                continue

            if (
                !work.turns.size
                && !work.settled
            ) {
                match = work

                break
            }

            match ??= work
        }

        if (
            !match
            && live
            && rootTurn === this.rootTurn
        )
            match = this.open(
                agent,
                rootTurn,
                `turn:${key}`,
            )

        if (!match)
            return undefined

        match.turns.add(turnId)
        this.owners.set(key, match.id)

        return match
    }

    private see = (
        agent: string,
        turnId: string,
    ): void => {
        let turns = this.seenTurns.get(agent)

        if (!turns) {
            turns = new Set()
            this.seenTurns.set(agent, turns)
        }

        rememberBounded(
            turns,
            turnId,
            SEEN_TURNS,
        )
    }

    private candidate = (
        agent: string,
        emitter: string,
        label: unknown,
        historical: boolean,
    ): void => {
        const known = this.candidates.get(agent)

        if (known) {
            if (
                !historical
                && known.emitter === emitter
            )
                known.historical = false

            return
        }

        // Untracked live work keeps its hold, so the lease stays held.
        if (this.candidates.size >= CANDIDATE_LIMIT)
            return

        this.candidates.set(
            agent,
            {
                emitter,
                label,
                historical,
                events: [],
                overflow: false,
                attempts: 0,
                reading: false,
            },
        )
        this.prove(agent)
    }

    private buffer = (
        candidate: Candidate,
        method: unknown,
        params: unknown,
    ): void => {
        if (
            candidate.historical
            || typeof method !== 'string'
            || !bufferedMethods.has(method)
        )
            return

        if (candidate.events.length >= CANDIDATE_EVENTS) {
            candidate.overflow = true
            const detail = method.startsWith('turn/') ? candidate.events.findIndex(entry => !entry.method.startsWith('turn/')) : -1

            if (detail < 0)
                return

            candidate.events.splice(detail, 1)
        }

        candidate.events.push({
            method,
            params,
        })
    }

    // The activity names a candidate. Only its exact metadata proves that the
    // reporting thread is its parent. The read runs outside the event loop.
    private prove = (agent: string): void => {
        const candidate = this.candidates.get(agent)

        if (
            this.closed
            || !candidate
            || candidate.reading
        )
            return

        candidate.reading = true
        void this.readParent(agent, candidate)
    }

    private async readParent(
        agent: string,
        candidate: Candidate,
    ): Promise<void> {
        let reply: NativeMessage

        try {
            reply = await this.request(
                'thread/read',
                {
                    threadId: agent,
                    includeTurns: false,
                },
            )
        } catch {
            candidate.reading = false

            if (this.candidates.get(agent) !== candidate)
                return

            candidate.attempts++

            // Unproved live work keeps its hold after the last attempt.
            if (candidate.attempts < READ_ATTEMPTS)
                this.schedule(
                    `proof:${agent}`,
                    candidate.attempts,
                    () => this.prove(agent),
                )
            else
                this.candidates.delete(agent)

            return
        }

        const thread = nativeObject(reply.thread)
        const current = (): boolean => !this.closed
            && this.candidates.get(agent) === candidate
        const proved = (): boolean => !this.children.has(agent)
            && nativeIdentifier(thread?.id) === agent
            && nativeIdentifier(thread?.parentThreadId) === candidate.emitter
            && (candidate.emitter === this.root || this.children.has(candidate.emitter))

        if (!current())
            return

        if (!proved()) {
            this.candidates.delete(agent)

            return
        }

        // The API keeps the first historical summary of a child, so a resumed
        // child is introduced with the final state its proved history shows.
        const initial = candidate.historical ? await this.historicalState(agent) : 'unknown'

        if (!current())
            return

        this.candidates.delete(agent)

        if (!proved())
            return

        this.rooted.add(agent)

        if (candidate.historical)
            this.resumed.add(agent)

        // A candidate that a live report claimed during the read is
        // introduced as unknown and settled by its own turns.
        const child = this.link(
            agent,
            candidate.emitter,
            thread?.agentNickname ?? candidate.label,
            candidate.historical,
            candidate.historical ? initial : 'unknown',
        )

        if (!child) {
            this.rooted.delete(agent)
            this.resumed.delete(agent)

            return
        }

        for (const entry of candidate.events)
            this.observe(entry.method, entry.params)

        if (candidate.overflow)
            this.log.markPartial(child)
    }

    // Reads a proved child's latest persisted turn. Only a final status is
    // used. Missing or unfinished history leaves the child unknown.
    private async historicalState(agent: string): Promise<ConversationNativeAgentState> {
        try {
            const reply = await this.request(
                'thread/turns/list',
                {
                    threadId: agent,
                    limit: 10,
                    sortDirection: 'desc',
                    itemsView: 'full',
                },
            )
            const latest = (Array.isArray(reply.data) ? reply.data : []).flatMap(entry => nativeObject(entry) ?? []).find(
                turn => nativeIdentifier(turn.id),
            )
            const state = nativeState(latest?.status)

            return NATIVE_AGENT_TERMINAL_STATES.has(state) ? state : 'unknown'
        } catch {
            return 'unknown'
        }
    }

    private childTurn = (
        thread: string,
        method: unknown,
        params: NativeMessage,
    ): void => {
        if (
            method !== 'turn/started'
            && method !== 'turn/completed'
        )
            return

        const turn = nativeObject(params.turn)
        const turnId = nativeIdentifier(turn?.id)
        const rootTurn = nativeIdentifier(turn?.rootTurnId)
        const child = this.children.get(thread)

        if (
            !turnId
            || !rootTurn
            || !child
        )
            return

        const work = this.match(
            thread,
            turnId,
            rootTurn,
            true,
        )
        this.see(thread, turnId)

        if (!work)
            return

        if (method === 'turn/started') {
            this.log.update(
                child,
                {
                    state: 'running',
                    coverage: 'partial',
                },
                `turn:${turnId}:start`,
            )

            return
        }

        // The persisted turn is read before the work is released, so its
        // visible result is imported even if a live item was missed.
        this.finishing.set(
            `${thread}:${turnId}`,
            {
                agent: thread,
                turnId,
                status: turn?.status,
            },
        )
        this.reconcile(thread)
    }

    // A final turn status is live evidence, even from a persisted turn.
    private settle = (
        agent: string,
        turnId: string,
        state: ConversationNativeAgentState,
    ): void => {
        const key = `${agent}:${turnId}`
        const child = this.children.get(agent)

        if (
            !child
            || !NATIVE_AGENT_TERMINAL_STATES.has(state)
        )
            return

        this.finishing.delete(key)
        rememberBounded(
            this.settledTurns,
            key,
            SETTLED_LIMIT,
        )
        this.log.update(
            child,
            {
                state,
                coverage: 'partial',
            },
            `turn:${turnId}:end`,
        )
        const owner = this.owners.get(key)
        this.owners.delete(key)
        const work = owner === undefined ? undefined : this.work.get(owner)

        if (!work)
            return

        work.turns.delete(turnId)
        work.settled++

        if (work.turns.size)
            return

        this.work.delete(work.id)
        this.log.release(`child-work:${work.id}`)
    }

    private reconcile = (agent: string): void => {
        if (this.closed)
            return

        if (this.reconciling.has(agent)) {
            this.rerun.add(agent)

            return
        }

        this.clearRetry(`turns:${agent}`)
        this.reconciling.add(agent)
        void this.reconcileTurns(agent)
    }

    private async reconcileTurns(agent: string): Promise<void> {
        let failed = false

        try {
            do {
                this.rerun.delete(agent)
                await this.replayTurns(agent)
            } while (
                this.rerun.has(agent)
                && !this.closed
            )

            this.failures.delete(agent)
        } catch {
            failed = true
        } finally {
            this.reconciling.delete(agent)
        }

        if (failed)
            this.retryTurns(agent)
    }

    private retryTurns = (agent: string): void => {
        if (this.closed)
            return

        const attempts = (this.failures.get(agent) ?? 0) + 1
        this.failures.set(agent, attempts)

        if (attempts < READ_ATTEMPTS) {
            this.schedule(
                `turns:${agent}`,
                attempts,
                () => this.reconcile(agent),
            )

            return
        }

        this.failures.delete(agent)
        const child = this.children.get(agent)

        if (child)
            this.log.markPartial(child)

        // A missing read is not evidence of quiescence. Only a live final
        // status settles its turn, and the child stays partial.
        for (const entry of [...this.finishing.values()]) {
            if (entry.agent === agent)
                this.settle(
                    agent,
                    entry.turnId,
                    nativeState(entry.status),
                )
        }
    }

    // Recent persisted turns recover child events missed before the proof.
    // Turns attributed to reported work settle it with live state. A resumed
    // child imports its earlier turns as partial history only.
    private async replayTurns(agent: string): Promise<void> {
        // Only turns that were finishing when this read began can fall back
        // to their live status. A turn that finishes during the read waits for
        // the rerun, so its visible result is read before the work is released.
        const requested = new Set(
            [...this.finishing.entries()].flatMap(([key, entry]) => entry.agent === agent ? [key] : []),
        )
        const reply = await this.request(
            'thread/turns/list',
            {
                threadId: agent,
                limit: 10,
                itemsView: 'full',
            },
        )
        const child = this.children.get(agent)

        if (
            this.closed
            || !child
            || !this.rooted.has(agent)
        )
            return

        if (!Array.isArray(reply.data))
            throw new Error('Codex did not return the child turns.')

        const resumed = this.resumed.has(agent)
        let latest: {
            id: string
            state: ConversationNativeAgentState
        } | undefined
        const turns = reply.data.flatMap(entry => nativeObject(entry) ?? [])
            .toSorted((first, second) => Number(first.startedAt ?? 0) - Number(second.startedAt ?? 0))

        for (const turn of turns) {
            const id = nativeIdentifier(turn.id)
            const rootTurn = nativeIdentifier(turn.rootTurnId)

            if (
                !id
                || !rootTurn
            )
                continue

            const key = `${agent}:${id}`
            const work = this.match(
                agent,
                id,
                rootTurn,
                false,
            )
            this.see(agent, id)

            if (
                !work
                && (!resumed || this.settledTurns.has(key))
            )
                continue

            // A spawn report inside a turn of current work is live work, so
            // the descendant is held before this turn can settle. Visible
            // content stays historical.
            for (const entry of Array.isArray(turn.items) ? turn.items : []) {
                const item = nativeObject(entry)

                if (item)
                    this.item(
                        agent,
                        item,
                        true,
                        !work || item.type !== 'subAgentActivity',
                        id,
                    )
            }

            if (!work) {
                latest = {
                    id,
                    state: nativeState(turn.status),
                }

                continue
            }

            const persisted = nativeState(turn.status)
            const finishing = this.finishing.get(key)

            if (NATIVE_AGENT_TERMINAL_STATES.has(persisted))
                this.settle(
                    agent,
                    id,
                    persisted,
                )
            else if (
                finishing
                && requested.has(key)
            )
                this.settle(
                    agent,
                    id,
                    nativeState(finishing.status),
                )
            else if (persisted === 'running')
                this.log.update(
                    child,
                    {
                        state: persisted,
                        coverage: 'partial',
                    },
                    `turn:${id}:start`,
                )
        }

        // A finishing turn outside the recent page keeps its live status,
        // but its visible result may be missing.
        for (const [key, entry] of [...this.finishing.entries()]) {
            if (!requested.has(key))
                continue

            this.log.markPartial(child)
            this.settle(
                agent,
                entry.turnId,
                nativeState(entry.status),
            )
        }

        if (resumed) {
            this.resumed.delete(agent)

            if (latest)
                this.log.update(
                    child,
                    {
                        state: latest.state,
                        coverage: 'partial',
                    },
                    `history:${latest.id}`,
                    true,
                )

            this.log.markPartial(child)
        }

        // Reported work without a child turn stays held and is reported as
        // partial, because nothing shows that it has finished.
        for (const work of this.work.values()) {
            if (
                work.agent !== agent
                || work.turns.size
                || work.settled
                || work.reported
            )
                continue

            work.reported = true
            this.log.markPartial(child)
        }
    }

    private schedule = (
        key: string,
        attempts: number,
        action: () => void,
    ): void => {
        if (
            this.closed
            || this.retries.has(key)
        )
            return

        const timer = setTimeout(
            () => {
                this.retries.delete(key)
                action()
            },
            READ_RETRY_MS * 2 ** attempts,
        )
        timer.unref()
        this.retries.set(key, timer)
    }

    private clearRetry = (key: string): void => {
        clearTimeout(
            this.retries.get(key),
        )
        this.retries.delete(key)
    }

    close = (): void => {
        this.closed = true

        for (const timer of this.retries.values())
            clearTimeout(timer)

        this.retries.clear()
        this.candidates.clear()
        this.work.clear()
        this.owners.clear()
        this.finishing.clear()
        this.history.clear()
        this.log.close()
    }

    private replay = (thread: string): void => {
        if (this.closed)
            return

        this.history.add(thread)

        if (!this.reading)
            void this.readHistory()
    }

    private async readHistory(): Promise<void> {
        this.reading = true

        try {
            for (const thread of this.history) {
                this.history.delete(thread)

                try {
                    await this.replayItems(thread)
                } catch {
                    const child = this.children.get(thread)

                    if (child)
                        this.log.markPartial(child)
                }
            }
        } finally {
            this.reading = false
        }
    }

    private async replayItems(threadId: string): Promise<void> {
        let cursor: string | undefined

        for (
            let page = 0;
            page < 4
            && !this.closed;
            page++
        ) {
            const reply = await this.request(
                'thread/items/list',
                {
                    threadId,
                    sortDirection: 'asc',
                    limit: 50,
                    ...(cursor && { cursor }),
                },
            )

            if (
                this.closed
                || !Array.isArray(reply.data)
            )
                return

            for (const entry of reply.data) {
                const wrapper = nativeObject(entry)
                const item = nativeObject(wrapper?.item) ?? wrapper

                if (item)
                    this.item(
                        threadId,
                        item,
                        true,
                        true,
                        nativeIdentifier(wrapper?.turnId),
                    )
            }

            const next = nativeIdentifier(reply.nextCursor)

            if (
                !next
                || next === cursor
            )
                return

            cursor = next
        }
    }
}
