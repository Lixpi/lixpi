import { NativeAgentObservationLog } from '@lixpi/agent-runtime/native-agent-observations'
import {
    nativeIdentifier,
    nativeObject,
    type NativeMessage,
} from '@lixpi/agent-runtime/native-harness'
import {
    type ConversationNativeAgentState,
} from '@lixpi/constants'

const tasks = new Set([
    'task_started',
    'task_progress',
    'task_notification',
    'task_updated',
    'task_summary',
])
const isAgentTool = (name: unknown): boolean => name === 'Agent' || name === 'Task'

type Child = {
    id: string
    background?: boolean
    run?: string
}

const terminalState = (status: unknown): ConversationNativeAgentState => {
    switch (status) {
        case 'completed':
            return 'completed'
        case 'failed':
            return 'failed'
        case 'stopped':
        case 'cancelled':
        case 'interrupted':
            return 'stopped'
        default:
            return 'unknown'
    }
}

const textContent = (value: unknown): string | undefined => {
    if (typeof value === 'string')
        return value

    if (!Array.isArray(value))
        return undefined

    return value.flatMap(block => {
        const part = nativeObject(block)

        return part?.type === 'text'
            && typeof part.text === 'string'
            ? [part.text]
            : []
    }).join('\n')
}

export class ClaudeNativeAgents {
    readonly log = new NativeAgentObservationLog('claude')
    private readonly children = new Map<string, Child>()
    private readonly pending = new Map<string, NativeMessage>()
    private readonly tasksById = new Map<string, string>()
    private root?: string

    bind = (root: string): void => {
        this.log.bind(root)
        this.root = root
    }

    observe = (event: NativeMessage): void => {
        if (
            !this.root
            || event.session_id !== this.root
        )
            return

        if (
            event.type === 'system'
            && typeof event.subtype === 'string'
            && tasks.has(event.subtype)
        ) {
            this.task(event)

            return
        }

        const parent = nativeIdentifier(event.parent_tool_use_id)

        if (
            event.parent_tool_use_id !== null
            && (!parent || !this.children.has(parent))
        )
            return

        if (event.type === 'stream_event') {
            const stream = nativeObject(event.event)

            if (stream?.type === 'content_block_start')
                this.toolUse(
                    nativeObject(stream.content_block),
                    parent,
                )

            return
        }

        const message = nativeObject(event.message)

        if (!Array.isArray(message?.content))
            return

        if (event.type === 'assistant') {
            const child = parent && this.children.get(parent)
            const id = nativeIdentifier(message.id) ?? nativeIdentifier(event.uuid)

            if (
                child
                && id
            )
                this.log.message(
                    child.id,
                    'assistant',
                    textContent(message.content),
                    `message:${id}`,
                )

            for (const block of message.content) {
                const part = nativeObject(block)

                this.toolUse(part, parent)

                if (
                    child
                    && part?.type === 'tool_use'
                    && !isAgentTool(part.name)
                    && typeof part.id === 'string'
                )
                    this.log.tool(
                        child.id,
                        part.name,
                        {},
                        `tool:${part.id}`,
                    )
            }
        }

        if (event.type === 'user') for (const block of message.content)
            this.toolResult(
                nativeObject(block),
            )
    }

    private toolUse = (
        part: NativeMessage | undefined,
        parent: string | undefined,
    ): void => {
        const use = nativeIdentifier(part?.id)

        if (
            !use
            || part?.type !== 'tool_use'
            || !isAgentTool(part.name)
        )
            return

        let child = this.children.get(use)
        const input = nativeObject(part.input)

        if (!child) {
            const id = this.log.childId(use)

            if (!this.log.announce(
                id,
                {
                    lineage: 'spawn',
                    parentNativeChildId: parent ? this.children.get(parent)!.id : null,
                },
                {
                    state: 'running',
                    coverage: 'partial',
                    ...(typeof input?.description === 'string' && { label: input.description }),
                },
                `tool:${use}:spawn`,
            ))
                return

            child = { id }
            this.children.set(use, child)
        }

        if (typeof input?.prompt === 'string') {
            child.background ??= input.run_in_background === true
            this.log.message(
                child.id,
                'delegated-instruction',
                input.prompt,
                `tool:${use}:prompt`,
            )
        }

        const waiting = this.pending.get(use)

        if (waiting) {
            this.pending.delete(use)
            this.log.release(`task:${use}`)
            this.task(waiting)
        }
    }

    private toolResult = (part: NativeMessage | undefined): void => {
        const use = nativeIdentifier(part?.tool_use_id)
        const child = use && this.children.get(use)

        if (
            !child
            || part?.type !== 'tool_result'
        )
            return

        if (
            part.is_error === true
            || child.background === false
        ) {
            this.log.update(
                child.id,
                {
                    state: part.is_error === true ? 'failed' : 'completed',
                    coverage: 'partial',
                },
                `tool:${use}:result-state`,
            )
            this.log.message(
                child.id,
                'assistant',
                textContent(part.content),
                `tool:${use}:result`,
            )
        }
    }

    private task = (event: NativeMessage): void => {
        const taskId = nativeIdentifier(event.task_id)
        const use = nativeIdentifier(event.tool_use_id)
            ?? (taskId && this.tasksById.get(taskId))

        if (!use) {
            if (
                event.subtype === 'task_started'
                || event.subtype === 'task_progress'
            )
                this.log.markUncertain()

            return
        }

        const child = this.children.get(use)

        if (!child) {
            if (this.pending.size >= 256) {
                this.log.markUncertain()

                return
            }

            this.pending.set(use, event)
            this.log.hold(`task:${use}`)

            return
        }

        const previous = taskId && this.tasksById.get(taskId)

        if (
            previous
            && previous !== use
        )
            return

        if (taskId)
            this.tasksById.set(taskId, use)

        const run = nativeIdentifier(event.run_id)

        if (event.subtype === 'task_started')
            child.run = run
        else if (
            run
            && child.run
            && run !== child.run
        )
            return

        const id = nativeIdentifier(event.uuid)
            ?? run
            ?? taskId
            ?? use
        const key = `task:${id}:${String(event.subtype)}`

        if (event.subtype === 'task_started') {
            if (typeof event.is_backgrounded === 'boolean')
                child.background = event.is_backgrounded

            this.log.update(
                child.id,
                {
                    state: 'running',
                    coverage: 'partial',
                    ...(typeof event.description === 'string' && { label: event.description }),
                },
                key,
            )
        }

        if (event.subtype === 'task_progress')
            this.log.tool(
                child.id,
                event.last_tool_name,
                { summary: event.summary },
                nativeIdentifier(event.uuid) ? key : undefined,
            )

        if (event.subtype === 'task_notification') {
            this.log.update(
                child.id,
                {
                    state: terminalState(event.status),
                    coverage: 'partial',
                },
                key,
            )
            this.log.message(
                child.id,
                'assistant',
                textContent(event.result) ?? event.summary,
                `${key}:result`,
            )
        }
    }
}
