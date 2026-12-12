import { info } from '@lixpi/debug-tools'

type TurnTimingStage =
    | 'accepted'
    | 'dispatch-picked-up'
    | 'addressed-delivery-contended'
    | 'owner-acquired'
    | 'owner-deferred'
    | 'graph-dispatched'
    | 'graph-isolate-ready'
    | 'graph-before-model'
    | 'graph-model-ready'
    | 'graph-tools-authorized'
    | 'model-route-read'
    | 'model-route-pinned'
    | 'model-admitted'
    | 'provider-first-text'
    | 'transcript-first-text'
    | 'native-claim-accepted'
    | 'native-claim-unconfirmed'
    | 'native-start-permitted'
    | 'native-start-denied'
    | 'native-start-unconfirmed'
    | 'native-start-invoked'
    | 'native-start-returned'
    | 'native-start-failed'
    | 'native-turn-recorded'
    | 'native-turn-unconfirmed'
    | 'native-observations-unconfirmed'
    | 'native-heartbeat-confirmed'
    | 'native-heartbeat-unconfirmed'
    | 'native-lease-expired'
    | 'native-turn-abandoned'
    | 'native-turn-ended'
    | 'native-first-text'
    | 'native-first-text-projected'
    | 'native-reply-settled'

type TurnTimingIdentity = {
    turnId?: string
    callId?: string
    attemptId?: string
}

export const logAgentTurnTiming = (
    stage: TurnTimingStage,
    identity: TurnTimingIdentity,
    elapsedMs: number,
): void => {
    if (process.env.AGENT_TURN_TIMING_DEBUG === 'true')
        info(
            `[AgentTurnTiming] ${stage}`,
            {
                ...identity,
                elapsedMs: Math.max(
                    0,
                    Math.round(elapsedMs),
                ),
            },
        )
}
