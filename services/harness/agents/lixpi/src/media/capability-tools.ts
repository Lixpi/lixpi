import {
    getStandingCapabilityModelTools,
    type CapabilityModelToolCall,
    type CapabilityModelToolDefinition,
} from '@lixpi/capability-system/backend'
import {
    type CapabilityGenerationTrace,
    type CapabilityJsonValue,
} from '@lixpi/constants'
import {
    type MediaApplication,
} from './application.ts'
import {
    type ProviderState,
} from './graph/state.ts'

const capabilityOnlyCompletion = [
    'A capability-only Tool has completed successfully and its generated Artifact is the result.',
    'Reply with one brief plain-language confirmation of what was created.',
    'Do not include code, pseudocode, code fences, imports, data literals, diagrams, visualizations, implementation steps, or a copy of the Artifact content.',
    'Do not propose unrelated follow-up work.',
].join(' ')

export const buildAnthropicRequiredCapabilityToolChoice = (name: string): Record<string, string> => ({
    type: 'tool',
    name,
})

export const buildOpenAIRequiredCapabilityToolChoice = (name: string): Record<string, string> => ({
    type: 'function',
    name,
})

export const buildGoogleRequiredCapabilityToolConfig = (name: string): Record<string, unknown> => ({
    functionCallingConfig: {
        mode: 'ANY',
        allowedFunctionNames: [name],
    },
})

export type CapabilityModelToolExecution = {
    call: CapabilityModelToolCall
    result: Record<string, CapabilityJsonValue>
}

const completed = (state: ProviderState): Set<string> => new Set(state.capabilityToolResults?.map(result => result.capabilityId))

export const hasPendingModelRequiredCapabilityOnlyOutput = (state: ProviderState): boolean => {
    const used = completed(state)

    return state.mediaCapability?.requiredOnlyOutputIds.some(id => !used.has(id)) === true
}

export const requiredCapabilityProducedOutput = (state: ProviderState): boolean => (state.capabilityOutputAssetIds?.length ?? 0) > 0

export const requiredCapabilityProducedCapabilityOnlyOutput = (state: ProviderState): boolean => requiredCapabilityProducedOutput(state)
    && state.capabilityOutputMediaAssetIds?.length === 0
    && state.enableImageGeneration === false
    && state.enableVideoGeneration === false

export const shouldExposeCapabilityModelTools = (state: ProviderState): boolean => (state.capabilityInvocationDepth ?? 0) === 0
    && state.mediaCapability?.exposeModelTools !== false

export class CapabilityModelToolExecutor {
    private readonly definitionsByName: Map<string, CapabilityModelToolDefinition>

    constructor(
        private readonly state: ProviderState,
        private readonly application: MediaApplication,
        private readonly options: { onGenerationTrace?: (trace: CapabilityGenerationTrace) => void } = {},
    ) {
        this.definitionsByName = new Map(
            (state.mediaCapability?.toolDefinitions ?? getStandingCapabilityModelTools()).map(tool => [tool.name, tool]),
        )
    }

    definitions(): CapabilityModelToolDefinition[] {
        return this.completionInstruction() ? [] : [...this.definitionsByName.values()]
    }

    recognizes(name: string): boolean {
        return this.definitionsByName.has(name)
    }

    pendingRequiredToolName(): string | undefined {
        const used = completed(this.state)

        return this.definitions().find(
            tool => tool.executionPolicy === 'model-required'
                && tool.capabilityId && !used.has(tool.capabilityId),
        )?.name
    }

    completionInstruction(): string | undefined {
        const used = completed(this.state)

        return this.state.mediaCapability?.requiredOnlyOutputIds.some(id => used.has(id))
            ? capabilityOnlyCompletion : undefined
    }

    withCompletionInstruction(prompt: string | undefined): string | undefined {
        const instruction = this.completionInstruction()

        return instruction ? [prompt, instruction].filter(Boolean).join('\n\n') : prompt
    }

    async execute(
        call: CapabilityModelToolCall,
        signal: AbortSignal,
    ): Promise<CapabilityModelToolExecution> {
        signal.throwIfAborted()
        const {
            result,
            patch,
            trace,
        } = await this.application.invokeCapabilityTool(this.state, call)
        const writable = this.state as Record<string, unknown>

        for (const [key, value] of Object.entries(patch))
            writable[key] = value

        if (trace)
            this.options.onGenerationTrace?.(trace)

        return {
            call,
            result,
        }
    }
}
