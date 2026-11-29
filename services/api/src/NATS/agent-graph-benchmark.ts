import { fork } from 'node:child_process'
import { once } from 'node:events'
import {
    type NatsConnection,
} from '@nats-io/transport-node'
import { prepareConversationGraph } from '../llm/agent/conversation-graph-driver.ts'
import { createEnrolledConversationGraphDriver } from '../llm/agent/conversation-graph-worker.ts'
import {
    graphReplayClock,
    measureGraphReplay,
    type GraphReplayTiming,
} from './agent-graph-benchmark-workload.ts'
import { startGraphProofWorker } from './agent-graph-proof.ts'

type Sample = GraphReplayTiming & { bootMs?: number }
type Worker = {
    instanceId: string
    publicKey: string
    seed: string
}
type Placement = 'inProcess' | 'standalone'

const warmSamples = 40
const coldSamples = 24
const concurrentBatches = 20

const withBoot = (
    timing: GraphReplayTiming,
    bootMs: number,
): Sample => ({
    ...timing,
    firstTextMs: timing.firstTextMs + bootMs,
    turnMs: timing.turnMs + bootMs,
    bootMs,
})

const measureColdInProcess = async (): Promise<Sample> => {
    const beforeFork = graphReplayClock()
    const child = fork(
        new URL('./agent-graph-benchmark-workload.ts', import.meta.url),
        [],
        {
            env: { LIXPI_GRAPH_BENCHMARK_IN_PROCESS_CHILD: 'true' },
            execArgv: ['--experimental-transform-types'],
            stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        },
    )
    const exit = once(child, 'exit')

    try {
        const result = await Promise.race([
            once(
                child,
                'message',
                { signal: AbortSignal.timeout(6000) },
            ).then(
                ([message]) => message as {
                    readyAt: number
                    timing: GraphReplayTiming
                },
            ),
            exit.then(() => { throw new Error('In-process replay child exited before completing the graph') }),
        ])

        return withBoot(result.timing, result.readyAt - beforeFork)
    } finally {
        if (child.exitCode === null)
            child.kill()

        await exit
    }
}

const stats = (samples: Sample[]) => {
    const percentiles = (key: keyof Sample) => {
        const sorted = samples.flatMap(sample => (sample[key] === undefined ? [] : [sample[key]])).sort((a, b) => a - b)
        const nearestRank = (quantile: number) => Number(
            sorted[Math.ceil(sorted.length * quantile) - 1]!.toFixed(2),
        )

        return sorted.length ? {
            p50: nearestRank(0.5),
            p95: nearestRank(0.95),
        } : undefined
    }
    const unique = (key: keyof Sample) => [...new Set(
        samples.map(sample => sample[key]),
    )]

    return {
        n: samples.length,
        firstTextMs: percentiles('firstTextMs'),
        toolPathMs: percentiles('toolPathMs'),
        turnMs: percentiles('turnMs'),
        bootMs: percentiles('bootMs'),
        modelCalls: unique('modelCalls'),
        toolCalls: unique('toolCalls'),
        budgetClaims: unique('budgetClaims'),
        checkpoints: unique('checkpoints'),
    }
}

const cohorts = (): Record<Placement, Sample[]> => ({
    inProcess: [],
    standalone: [],
})

export const runGraphBenchmark = async (
    api: NatsConnection,
    servers: string[],
    workers: [Worker, Worker],
): Promise<void> => {
    const start = async (worker: Worker) => await startGraphProofWorker(
        servers,
        worker.publicKey,
        { NATS_GRAPH_WORKER_NKEY_SEED: worker.seed },
        worker.instanceId,
    )
    const warm = cohorts()
    const concurrent = cohorts()
    const cold = cohorts()
    const remote = createEnrolledConversationGraphDriver(
        api,
        workers.map(worker => worker.instanceId),
    )
    const measure = {
        inProcess: async () => await measureGraphReplay(prepareConversationGraph),
        standalone: async () => await measureGraphReplay(remote),
    }
    const order = (index: number): Placement[] => (index % 2 ? ['standalone', 'inProcess'] : ['inProcess', 'standalone'])
    const stopWorkers = [await start(workers[0])]

    try {
        stopWorkers.push(await start(workers[1]))

        for (const placement of order(0))
            await Promise.all([measure[placement](), measure[placement]()])

        for (let index = 0; index < warmSamples; index++)
            for (const placement of order(index))
                warm[placement].push(await measure[placement]())

        for (let index = 0; index < concurrentBatches; index++)
            for (const placement of order(index))
                concurrent[placement].push(...(await Promise.all([measure[placement](), measure[placement]()])))
    } finally {
        await Promise.all(
            stopWorkers.map(stop => stop()),
        )
    }

    const coldRemote = createEnrolledConversationGraphDriver(api, [workers[0].instanceId])
    const measureCold = {
        inProcess: measureColdInProcess,
        standalone: async () => {
            const beforeFork = graphReplayClock()
            const stop = await start(workers[0])
            const bootMs = graphReplayClock() - beforeFork

            try {
                return withBoot(await measureGraphReplay(coldRemote), bootMs)
            } finally {
                await stop()
            }
        },
    }

    for (let index = 0; index < coldSamples; index++)
        for (const placement of order(index))
            cold[placement].push(await measureCold[placement]())

    for (const [name, groups] of Object.entries({
        warm,
        concurrent,
        cold,
    }))
        for (const [placement, samples] of Object.entries(groups))
            process.stdout.write(`GRAPH_REPLAY ${name} ${placement} ${JSON.stringify(
                stats(samples),
            )}\n`)
}
