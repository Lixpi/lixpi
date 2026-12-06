import {
    lstat,
    mkdtemp,
    readFile,
    rm,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    afterEach,
    beforeEach,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type AgentGraphManifest,
} from '@lixpi/agent-runtime/wire'
import { GraphEnvironments } from './graph-environments.ts'

const dedicated = {
    participantKey: 'a'.repeat(64),
    isolation: 'dedicated' as const,
}
const sibling = {
    participantKey: 'b'.repeat(64),
    isolation: 'dedicated' as const,
}
const shared = {
    ...dedicated,
    isolation: 'shared' as const,
}
let directory: string

beforeEach(async () => void (directory = await mkdtemp(join(tmpdir(), 'graph-environments-'))))

afterEach(async () => {
    vi.restoreAllMocks()
    await rm(directory, {
        recursive: true,
        force: true,
    })
})

const fixture = async () => {
    const engine = {
        workspaceFilesystemRuntime: vi.fn(async (path: string) => ({
            image: 'runner-image',
            engineDirectory: path,
        })),
        graphEnvironmentImage: vi.fn(async () => 'pinned-graph-image'),
        launchGraphEnvironment: vi.fn(async () => {}),
        removeGraphEnvironment: vi.fn(async () => {}),
    }
    const graph = vi.fn(async () => [])
    const input = vi.fn(async () => ({}))
    const connect = vi.fn(() => ({
        ready: Promise.resolve(),
        graph,
        input,
    }))
    const stop = new AbortController()
    const environments = new GraphEnvironments({
        engine,
        runnerId: 'runner-1',
        directory,
        sharedSocket: '/run/lixpi-agent-environment/agent.sock',
        image: 'agent-environment:local',
        limits: {
            memoryBytes: 1024 ** 3,
            cpus: 2,
            pids: 128,
            tmpBytes: 16 * 1024 ** 2,
        },
        capacity: 2,
        leaseMs: 30_000,
        stop: stop.signal,
        connect,
    })
    await environments.initialize()

    return {
        environments,
        connect,
        engine,
        graph,
        stop,
    }
}

it('keeps shared dispatch hot without inspecting or creating a container per turn', async () => {
    const {
        environments,
        engine,
        connect,
        graph,
        stop,
    } = await fixture()
    await environments.ready(stop.signal)
    const manifest = {
        kind: 'agent',
        environment: shared,
    } as AgentGraphManifest

    for (const environment of [shared, {
        ...shared,
        participantKey: sibling.participantKey,
    }]) {
        await environments.prepare(environment, stop.signal)
        await environments.graph({
            ...manifest,
            environment,
        }, vi.fn(), stop.signal)
    }

    expect(connect).toHaveBeenCalledTimes(1)
    expect(graph).toHaveBeenCalledTimes(2)
    expect(engine.workspaceFilesystemRuntime).not.toHaveBeenCalled()
    expect(engine.launchGraphEnvironment).not.toHaveBeenCalled()
})

it('warms one dedicated container per participant, keeps it across idle turns, and protects its lease', async () => {
    const {
        environments,
        engine,
        connect,
        stop,
    } = await fixture()
    const now = vi.spyOn(Date, 'now').mockReturnValue(100_000)
    const launch = {
        kind: 'agent-environment-prepare' as const,
        environment: dedicated,
    }

    await expect(Promise.all([environments.control(launch, true), environments.control(launch, true)])).resolves.toEqual([{ ok: true }, { ok: true }])
    expect(environments.dedicatedFreeSlots).toBe(1)
    expect(engine.launchGraphEnvironment).toHaveBeenCalledTimes(1)
    const root = join(directory, 'graph-environments', dedicated.participantKey)
    expect((await lstat(root)).mode & 0o777).toBe(0o750)
    expect((await lstat(join(root, 'control'))).mode & 0o777).toBe(0o770)
    expect((await lstat(join(root, 'lease'))).mode & 0o777).toBe(0o640)
    expect(await readFile(join(root, 'lease'), 'utf8')).toBe('130000')

    await expect(environments.control({
        kind: 'agent-environment-confirm',
        environment: dedicated,
    }, true)).resolves.toEqual({ ok: true })

    now.mockReturnValue(120_000)
    await environments.maintain(true)
    expect((await lstat(join(root, 'lease'))).mode & 0o777).toBe(0o640)
    expect(await readFile(join(root, 'lease'), 'utf8')).toBe('150000')

    now.mockReturnValue(131_000)
    const manifest = {
        kind: 'agent',
        environment: dedicated,
    } as AgentGraphManifest
    await environments.prepare(dedicated, stop.signal)
    await environments.graph(manifest, vi.fn(), stop.signal)
    expect(connect).toHaveBeenCalledTimes(1)
    expect(engine.launchGraphEnvironment).toHaveBeenCalledTimes(1)
})

it('expires an uncommitted reservation and reconciles only the confirmed peer after restart', async () => {
    const original = await fixture()
    const now = vi.spyOn(Date, 'now').mockReturnValue(100_000)
    await original.environments.prepare(dedicated, original.stop.signal)
    await original.environments.prepare(sibling, original.stop.signal)
    await original.environments.control({
        kind: 'agent-environment-confirm',
        environment: sibling,
    }, true)

    now.mockReturnValue(120_000)
    const restarted = await fixture()
    await restarted.environments.maintain(true)
    expect(restarted.engine.launchGraphEnvironment).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: sibling.participantKey }))

    now.mockReturnValue(131_000)
    await restarted.environments.maintain(true)
    expect(restarted.engine.removeGraphEnvironment).toHaveBeenCalledExactlyOnceWith('runner-1', dedicated.participantKey)
    expect(restarted.environments.dedicatedFreeSlots).toBe(1)
})

it('does not confirm release during execution and reaps only the selected dedicated environment', async () => {
    const {
        environments,
        engine,
        graph,
        stop,
    } = await fixture()
    const finished = Promise.withResolvers<[]>()
    const started = Promise.withResolvers<void>()
    graph.mockImplementationOnce(async () => {
        started.resolve()

        return await finished.promise
    })
    const manifest = {
        kind: 'agent',
        environment: dedicated,
    } as AgentGraphManifest
    await environments.prepare(sibling, stop.signal)
    const execution = environments.graph(manifest, vi.fn(), stop.signal)
    await started.promise
    const release = {
        kind: 'agent-environment-release' as const,
        environment: dedicated,
    }

    await expect(environments.control(release, true)).resolves.toEqual({ ok: false })
    expect(engine.removeGraphEnvironment).not.toHaveBeenCalled()
    await expect(environments.prepare(dedicated, stop.signal)).rejects.toThrow('AGENT_ENVIRONMENT_UNAVAILABLE')
    expect(environments.dedicatedFreeSlots).toBe(0)

    finished.resolve([])
    await execution
    await expect(environments.control(release, true)).resolves.toEqual({ ok: true })
    expect(engine.removeGraphEnvironment).toHaveBeenCalledExactlyOnceWith('runner-1', dedicated.participantKey)
    expect(environments.dedicatedFreeSlots).toBe(1)
})
