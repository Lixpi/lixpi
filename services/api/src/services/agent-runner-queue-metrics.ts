// Each replica reports the oldest hosted launch it retried during this interval.
// CloudWatch takes the maximum across replicas in the scaling group's alarm.
import { log as debugLog } from '@lixpi/debug-tools'
export class AgentRunnerQueueMetrics {
    private oldest?: number
    private timer?: ReturnType<typeof setInterval>

    constructor(
        private readonly group: string | undefined,
        private readonly write: (line:string) => void = line => debugLog(line),
        private readonly now = Date.now,
    ) {}

    observe(createdAt:number):void {
        if (
            this.group
            && Number.isFinite(createdAt)
        )
            this.oldest = Math.min(this.oldest ?? createdAt, createdAt)
    }

    flush():void {
        if (!this.group)
            return

        const timestamp = this.now()
        const seconds = this.oldest === undefined ? 0 : Math.max(
            0,
            Math.floor((timestamp - this.oldest) / 1000),
        )
        this.oldest = undefined
        this.write(
            JSON.stringify({
                _aws:{
                    Timestamp:timestamp,
                    CloudWatchMetrics:[{
                        Namespace:'Lixpi/AgentRunner',
                        Dimensions:[['AutoScalingGroupName']],
                        Metrics:[{
                            Name:'OldestLaunchQueueAge',
                            Unit:'Seconds',
                        }],
                    }],
                },
                AutoScalingGroupName:this.group,
                OldestLaunchQueueAge:seconds,
            }),
        )
    }

    start():void {
        if (
            this.group
            && !this.timer
        )
            this.timer = setInterval(() => this.flush(), 30_000).unref()
    }

    stop():void {
        clearInterval(this.timer)
        this.timer = undefined
    }
}
export const hostedLaunchQueueMetrics = new AgentRunnerQueueMetrics(process.env.AGENT_RUNNER_HOSTED_AUTO_SCALING_GROUP_NAME)
