import {
    BaseChatModel,
    type BindToolsInput,
} from '@langchain/core/language_models/chat_models'
import {
    type BaseMessage,
} from '@langchain/core/messages'
import {
    type ChatResult,
} from '@langchain/core/outputs'
import { DynamicStructuredTool } from '@langchain/core/tools'
import { convertToOpenAITool } from '@langchain/core/utils/function_calling'
import { CallbackCheckpointer } from './callback-checkpointer.ts'
import {
    type AgentGraphPorts,
} from './graph.ts'
import { GraphToolCall } from './graph-tool-call.ts'
import {
    type AgentModelCallOptions,
} from './harness.ts'
import {
    type AgentGraphCall,
    type AgentGraphManifest,
} from './wire.ts'

type CallbackModelOptions = AgentModelCallOptions & {
    graphTools?: ReturnType<typeof convertToOpenAITool>[]
    graphToolChoice?: string
}

class CallbackModel extends BaseChatModel<CallbackModelOptions> {
    readonly profile: { contextWindow: number }
    readonly maxTokens: number

    constructor(
        manifest: AgentGraphManifest,
        private readonly call: AgentGraphCall,
    ) {
        super({
            maxRetries: 0,
            cache: false,
        })
        this.profile = { contextWindow: manifest.model.profile.contextWindow }
        this.maxTokens = manifest.model.maxTokens
    }

    _llmType(): string {
        return 'lixpi-scoped-graph-model'
    }

    override get callKeys(): string[] {
        return [...super.callKeys, 'graphTools', 'graphToolChoice', 'emitText']
    }

    override bindTools(
        tools: BindToolsInput[],
        options: Partial<CallbackModelOptions> = {},
    ) {
        return this.withConfig({
            graphTools: tools.map(tool => convertToOpenAITool(tool)),
            graphToolChoice: options.tool_choice,
        })
    }

    async _generate(
        messages: BaseMessage[],
        options: this['ParsedCallOptions'],
    ): Promise<ChatResult> {
        const message = await this.call<BaseMessage>({
            operation: 'invoke-model',
            messages,
            tools: options.graphTools ?? [],
            toolChoice: options.graphToolChoice,
            emitText: options.emitText,
        })

        return { generations: [{
            text: message.text,
            message,
        }] }
    }
}

export const connectCallbackPorts = (
    manifest: AgentGraphManifest,
    call: AgentGraphCall,
): AgentGraphPorts => {
    const assertCurrent = async () => await call<void>({ operation: 'assert-current' })

    return {
        model: new CallbackModel(manifest, call),
        tools: manifest.tools.map(
            tool => new DynamicStructuredTool({
                name: tool.name,
                description: tool.description,
                verboseParsingErrors: true,
                schema: tool.schema as ConstructorParameters<typeof DynamicStructuredTool>[0]['schema'],
                func: async input => await call<string>({
                    operation: 'invoke-tool',
                    name: tool.name,
                    input,
                    callId: GraphToolCall.current(),
                }),
            }),
        ),
        assertCurrent,
        beforeModel: async messages => await call({
            operation: 'before-model',
            messages,
        }),
        beforeTool: async () => await call({ operation: 'before-tool' }),
        consumeToolBudget: async (name, callId) => await call({
            operation: 'consume-tool-budget',
            name,
            callId,
        }),
        authorizeTool: async (name, input) => await call({
            operation: 'authorize-tool',
            name,
            input,
        }),
        ...(manifest.toolListAuthorization === true && {
            authorizeTools: async names => await call({
                operation: 'authorize-tool-list',
                names,
            }),
        }),
        checkpointer: new CallbackCheckpointer(manifest.checkpointThreadId, call),
        scratch: {
            assertCurrent,
            list: async () => await call({ operation: 'scratch-list' }),
            read: async path => await call({
                operation: 'scratch-read',
                path,
            }),
            write: async (
                path,
                content,
                revision,
            ) => await call({
                operation: 'scratch-write',
                path,
                content,
                revision,
            }),
        },
        seed: async () => await call({ operation: 'seed' }),
    }
}
