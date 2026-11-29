import { AnthropicBedrock } from '@anthropic-ai/bedrock-sdk'
import {
    type Message,
    type MessageCreateParamsNonStreaming,
    type RawMessageStreamEvent,
} from '@anthropic-ai/sdk/resources/messages'
import { bedrockInference } from '../providers/bedrock-inference.ts'

export type AgentBedrockTransport = {
    create: (
        request: MessageCreateParamsNonStreaming,
        signal?: AbortSignal,
    ) => Promise<Message>
    stream: (
        request: MessageCreateParamsNonStreaming,
        signal?: AbortSignal,
    ) => AsyncIterable<RawMessageStreamEvent> & { finalMessage: () => Promise<Message> }
}

export const createAgentBedrockTransport = (region = bedrockInference.region): AgentBedrockTransport => {
    const client = new AnthropicBedrock({
        awsRegion: region,
        maxRetries: 0,
    })

    return {
        create: async (request, signal) => await client.messages.create(request, { signal }),
        stream: (request, signal) => client.messages.stream(request, { signal }),
    }
}
