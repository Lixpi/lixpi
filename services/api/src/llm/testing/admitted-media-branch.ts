import {
    resolveMediaBranch as resolveBranch,
    type MediaBranchVlmRawResolution,
    type ResolveMediaBranchDeps,
} from '@lixpi/agent-runtime/media/graph/media-branch-resolver'
import {
    type ProviderState,
} from '@lixpi/agent-runtime/media/graph/state'
import {
    type default as NatsService,
} from '@lixpi/nats-service'
import {
    callStructuredVlm,
    type VlmCallArgs,
    type VlmCallResult,
} from '../structured-vlm/structured-vlm-client.ts'
import { resolveImageUrls } from '../utils/attachments.ts'
import { requiredCapabilityProducedCapabilityOnlyOutput } from '../../capability-system/capability-state-resolver.ts'

export const resolveMediaBranch = async (
    state: ProviderState,
    dependencies: {
        natsService: NatsService
        publisher: ResolveMediaBranchDeps['publisher']
        abortSignal?: AbortSignal
        callVlm?: (args: VlmCallArgs) => Promise<VlmCallResult<MediaBranchVlmRawResolution>>
    },
): Promise<Partial<ProviderState>> =>
    await resolveBranch(
        state,
        {
            resolveImages: async images => await resolveImageUrls(images, dependencies.natsService),
            publisher: dependencies.publisher,
            abortSignal: dependencies.abortSignal,
            capabilityOnlyOutput: requiredCapabilityProducedCapabilityOnlyOutput(state),
            callVlm: async args => await (dependencies.callVlm ?? callStructuredVlm<MediaBranchVlmRawResolution>)({
                ...args,
                natsService: dependencies.natsService,
            }),
        },
    )
