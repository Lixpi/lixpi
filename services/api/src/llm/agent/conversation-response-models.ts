import {
    conversationResponseCatalogModel,
    conversationResponseMetadata,
    type AiModel,
    type ConversationParticipant,
    type ConversationResponseMetadata,
    type ConversationResponseMetadataFacts,
    type ConversationTaskAttempt,
} from '@lixpi/constants'
import { warn } from '@lixpi/debug-tools'
import {
    type BoundRunnerParticipant,
} from '../../services/agent-runner-bindings.ts'

export type ConversationResponseModelReader = (modelId: string) => Promise<ConversationResponseMetadataFacts>

// Display facts for a model ID a native harness verified when it bound. The
// catalog supplies the provider, titles and icon only when exactly one row
// names that ID. The reported ID stays as recorded, because it is the model
// that ran even when the catalog lists the family under another version.
export const catalogResponseModel = async (
    modelId: string,
    listModels: () => Promise<AiModel[]>,
): Promise<ConversationResponseMetadataFacts> => {
    try {
        const matches = (await listModels()).filter(model => model.modelVersion === modelId || model.model === modelId)

        return matches.length === 1
            ? {
                ...conversationResponseCatalogModel(matches[0]),
                modelId,
            }
            : { modelId }
    } catch (error) {
        // A reply is saved without catalog titles rather than failing on a
        // display lookup.
        warn(
            '[ConversationResponseModels] catalog lookup failed',
            { message: error instanceof Error ? error.message.slice(0, 400) : 'Catalog unavailable' },
        )

        return { modelId }
    }
}

// A runner's binding records what executed an attempt: the harness it
// launched and, for Claude Code and Codex, the model and reasoning effort the
// native harness verified before binding. Only the binding for the attempt's
// own runner profile counts. A custom adapter's model ID is its own report,
// so it is kept without catalog attribution, and it has no verified effort.
export const nativeResponseMetadata = async (
    attempt: Pick<ConversationTaskAttempt, 'runnerProfile'>,
    participant: Pick<ConversationParticipant, 'harness'> | undefined,
    observed: Pick<BoundRunnerParticipant, 'runnerId' | 'profileId' | 'harness' | 'modelId' | 'reasoningEffort'> | undefined,
    readModel?: ConversationResponseModelReader,
): Promise<ConversationResponseMetadata | undefined> => {
    const binding = attempt.runnerProfile
        && observed?.runnerId === attempt.runnerProfile.runnerId
        && observed.profileId === attempt.runnerProfile.profileId
        ? observed
        : undefined
    const harness = binding?.harness ?? participant?.harness

    if (!harness)
        return undefined

    const verified = harness !== 'custom'
    const modelId = binding?.modelId
    let facts: ConversationResponseMetadataFacts = {}

    if (modelId)
        facts = verified
            && readModel
            ? await readModel(modelId)
            : { modelId }

    if (verified)
        facts = {
            ...facts,
            reasoningEffort: binding?.reasoningEffort,
        }

    return conversationResponseMetadata(harness, facts)
}
