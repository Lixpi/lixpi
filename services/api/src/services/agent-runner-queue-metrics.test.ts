import { describe,expect,it,vi } from 'vitest'
import { AgentRunnerQueueMetrics } from './agent-runner-queue-metrics.ts'
describe('hosted launch queue metrics',() => {
    it('publishes the oldest observed wait then zero for an empty interval',() => {
        const write = vi.fn()
        const metrics = new AgentRunnerQueueMetrics('hosted',write,() => 40_000)
        metrics.observe(33_000)
        metrics.observe(4_000)
        metrics.flush()
        metrics.flush()
        expect(write.mock.calls.map(([line]) => JSON.parse(line).OldestLaunchQueueAge)).toEqual([36,0])
        expect(JSON.parse(write.mock.calls[0][0])).toMatchObject({
            AutoScalingGroupName:'hosted',
            _aws:{CloudWatchMetrics:[{
                Namespace:'Lixpi/AgentRunner',
                Dimensions:[['AutoScalingGroupName']],
            }]},
        })
    })
})
