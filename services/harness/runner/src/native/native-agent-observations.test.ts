import {
    describe,
    expect,
    it,
} from 'vitest'
import { CONVERSATION_NATIVE_REPLY_MAX_BYTES } from '@lixpi/constants'
import { NativeAgentObservationLog } from '@lixpi/agent-runtime/native-agent-observations'

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/u
const root = {
    lineage: 'spawn' as const,
    parentNativeChildId: null,
}

const announced = (childId = 'thread-1'): NativeAgentObservationLog => {
    const log = new NativeAgentObservationLog('codex')
    log.bind('root-thread')
    log.announce(
        childId,
        root,
        { state: 'running' },
        'proof',
    )

    return log
}

const drain = (log: NativeAgentObservationLog) => log.take(10_000, 100_000_000)

// =============================================================================
// NATIVE AGENT OBSERVATION LOG
// =============================================================================

describe('native agent observation log', () => {
    it('introduces each verified child before its details with scoped token identities', () => {
        const log = new NativeAgentObservationLog('codex')
        log.bind('root-thread')
        const other = new NativeAgentObservationLog('codex')
        other.bind('other-root')
        const long = 'x'.repeat(200)
        const hashed = log.childId(long)

        expect(log.childId('thread-1')).toBe('thread-1')
        expect(hashed).toMatch(/^codex\.[a-f0-9]{48}$/u)
        expect(log.childId(long)).toBe(hashed)
        expect(other.childId(long)).not.toBe(hashed)

        log.message('thread-1', 'assistant', 'Before lineage')
        expect(log.pending()).toBe(0)
        expect(log.announce('thread-1', root, {
            state: 'running',
            label: 'Review\nfiles',
        }, 'proof')).toBe(true)
        expect(log.announce('thread-2', {
            lineage: 'spawn',
            parentNativeChildId: 'missing-parent',
        }, { state: 'running' }, 'proof')).toBe(false)
        log.message('thread-1', 'delegated-instruction', 'Inspect the parser')
        log.message('thread-1', 'delegated-instruction', 'Inspect the parser')
        log.tool('thread-1', 'command', {
            state: 'completed',
            summary: 'ls',
        }, 'item:1')

        const batch = log.take()
        expect(batch).toMatchObject([
            {
                nativeChildId: 'thread-1',
                sequence: 1,
                kind: 'state',
                lineage: 'spawn',
                parentNativeChildId: null,
                state: 'running',
                label: 'Review files',
                coverage: 'reported',
            },
            {
                sequence: 2,
                kind: 'message',
                role: 'delegated-instruction',
                text: 'Inspect the parser',
            },
            {
                sequence: 3,
                kind: 'tool',
                name: 'command',
                state: 'completed',
                summary: 'ls',
            },
        ])
        expect(batch).toHaveLength(3)
        expect(batch.every(observation => TOKEN.test(observation.sourceEventId))).toBe(true)
        expect(new Set(batch.map(observation => observation.sourceEventId)).size).toBe(3)
    })

    it('clips visible text to the reply limit without control characters or broken characters', () => {
        const log = announced()
        log.take()
        log.message('thread-1', 'assistant', `\u001b[31m${'é'.repeat(20_000)}`)
        const [message] = log.take()
        const text = message.kind === 'message' ? message.text : ''

        expect(message).toMatchObject({
            kind: 'message',
            truncated: true,
        })
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(CONVERSATION_NATIVE_REPLY_MAX_BYTES)
        expect(text.startsWith(' [31m')).toBe(true)
        expect(text.includes('\uFFFD')).toBe(false)
    })

    it('evicts the oldest details on overflow and records the child as partial', () => {
        const log = announced()
        log.take()

        for (let step = 0; step < 520; step++)
            log.tool('thread-1', 'command', {
                state: 'completed',
                summary: `step ${step}`,
            }, `item:${step}`)

        const queued = drain(log)
        const tools = queued.filter(observation => observation.kind === 'tool')
        expect(tools).toHaveLength(512)
        expect(tools[0]).toMatchObject({ summary: 'step 8' })
        expect(queued.filter(observation => observation.kind === 'state')).toMatchObject([{
            state: 'running',
            coverage: 'partial',
        }])

        log.update('thread-1', { state: 'completed' }, 'turn:1')
        expect(log.take()).toMatchObject([{
            kind: 'state',
            state: 'completed',
            coverage: 'partial',
        }])
    })

    it('marks a queued introduction partial in place so it still precedes the details', () => {
        const log = announced()
        log.message('thread-1', 'assistant', 'Visible result')
        log.markPartial('thread-1')

        expect(log.take()).toMatchObject([
            {
                kind: 'state',
                sequence: 1,
                coverage: 'partial',
            },
            {
                kind: 'message',
                sequence: 2,
            },
        ])
    })

    it('takes eligible observations in order within the batch and byte limits and restores them in front', () => {
        const log = announced()

        for (const text of ['one', 'two', 'three'])
            log.message('thread-1', 'assistant', text)

        const messages = log.take(8, 128_000, observation => observation.kind === 'message')
        expect(messages.map(observation => observation.sequence)).toEqual([2, 3, 4])
        expect(log.take().map(observation => observation.sequence)).toEqual([1])
        log.restore(messages)
        expect(log.take(2).map(observation => observation.sequence)).toEqual([2, 3])
        drain(log)

        for (let index = 0; index < 5; index++)
            log.message('thread-1', 'assistant', `${index}${'a'.repeat(30_000)}`)

        expect(log.take()).toHaveLength(4)
        expect(log.take()).toHaveLength(1)
    })

    it('retries a refused introduction as partial at its position, then drops the child', () => {
        const log = announced()
        const [state] = log.take()
        log.omit([state])
        const [retry] = log.take()

        expect(retry).toMatchObject({
            kind: 'state',
            sequence: state.sequence,
            coverage: 'partial',
        })
        expect(retry.sourceEventId).not.toBe(state.sourceEventId)

        log.omit([retry])
        log.omit(log.take())
        expect(log.has('thread-1')).toBe(false)
        expect(log.pending()).toBe(0)
        expect(log.activeChildren()).toBe(1)
        log.update('thread-1', { state: 'completed' }, 'terminal-after-rejection')
        expect(log.activeChildren()).toBe(0)
        log.message('thread-1', 'assistant', 'After the child was dropped')
        expect(log.pending()).toBe(0)
    })

    it('leaves resumed work active when a terminal event is replayed', () => {
        const log = announced()
        log.update('thread-1', { state: 'completed' }, 'turn:one:complete')
        log.update('thread-1', { state: 'running' }, 'turn:two:start')
        log.update('thread-1', { state: 'completed' }, 'turn:one:complete')

        expect(log.activeChildren()).toBe(1)
        expect(log.stateOf('thread-1')).toBe('running')
        expect(() => log.bind('another-root')).toThrow('cannot change')
    })

    it('treats work beyond the child limit as unresolved', () => {
        const log = announced()

        for (let index = 0; index < 255; index++)
            log.announce(`finished-${index}`, root, { state: 'completed' }, 'history', true)

        log.update('thread-1', { state: 'completed' }, 'terminal')
        expect(log.activeChildren()).toBe(0)
        expect(log.announce('overflow', root, { state: 'running' }, 'new work')).toBe(false)
        expect(log.activeChildren()).toBe(1)
    })

    it('counts live children that have not finished, including unknown ones', () => {
        const log = announced('live')
        log.announce('historical', root, { state: 'running' }, 'proof', true)
        log.announce('finished', root, { state: 'running' }, 'proof')
        log.update('finished', { state: 'completed' }, 'turn:1')

        expect(log.activeChildren()).toBe(1)
        expect(log.activeChildren(new Set([
            'historical',
            'finished',
        ]))).toBe(0)
        log.update('live', { state: 'unknown' }, 'status:unknown')
        expect(log.activeChildren()).toBe(1)
        log.update('live', { state: 'failed' }, 'turn:1')
        expect(log.activeChildren()).toBe(0)
    })

    it('fences records left by an earlier attempt and reintroduces the child as partial', () => {
        const log = announced()
        log.hold('child-work')
        log.fence()
        const [introduction] = log.take()
        expect(introduction).toMatchObject({
            kind: 'state',
            coverage: 'reported',
        })

        log.message('thread-1', 'assistant', 'Taken under the first attempt')
        const unsent = log.take()
        log.message('thread-1', 'assistant', 'Still queued')
        log.fence()
        log.restore(unsent)
        log.omit(unsent)
        const next = drain(log)

        expect(next).toMatchObject([{
            kind: 'state',
            nativeChildId: 'thread-1',
            state: 'running',
            coverage: 'partial',
        }])
        expect(next).toHaveLength(1)
        expect(next[0].sequence).toBeGreaterThan(unsent[0].sequence)
        expect(log.activeChildren()).toBe(2)
    })

    it('reintroduces a previously live completed child as historical without restoring old text', () => {
        const log = announced()
        log.hold('child-work')
        log.update('thread-1', { state: 'completed' }, 'turn:1')
        log.message('thread-1', 'assistant', 'Old text')
        log.fence()
        const unsent = log.take()
        log.message('thread-1', 'assistant', 'Still queued')
        log.fence()
        log.restore(unsent)
        log.omit(unsent)
        const next = drain(log)

        expect(next).toHaveLength(1)
        expect(next[0]).toMatchObject({
            kind: 'state',
            nativeChildId: 'thread-1',
            state: 'completed',
            coverage: 'partial',
            historical: true,
        })
        expect(next[0].sequence).toBeGreaterThan(unsent.at(-1)!.sequence)
        expect(log.stateOf('thread-1')).toBe('completed')
        expect(log.activeChildren()).toBe(1)
    })
})
