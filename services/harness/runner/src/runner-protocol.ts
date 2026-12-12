import {
    type WorkspaceLockOperation,
    type WorkspaceLockRow,
} from './sandbox/workspace-filesystem.ts'
import {
    type AgentFileResource,
    type AgentLocalModelDescriptor,
    type AgentPrivateSandboxOperation,
    type AgentPrivateSandboxResult,
    type ConversationNativeDelegation,
} from '@lixpi/constants'
import {
    type SandboxFailureCode,
    type SandboxInstance,
    type SandboxLaunchRequest,
    type SandboxProfile,
    type SandboxRunnerLocation,
} from './sandbox/sandbox-types.ts'

export type RunnerProfile = Pick<SandboxProfile, 'profileId' | 'harness' | 'owner' | 'authModes'>
    & {
        fileResources?: AgentFileResource[]
        codexSettingsSignIn?: true
    }
export type RunnerTarget = Pick<
    SandboxInstance,
    'customerId' | 'organizationId' | 'workspaceId' | 'conversationId' | 'sessionGeneration' | 'participantId' | 'instanceId'
>

export type RunnerBinding = {
    customProtocolVersion?: 1
    modelClass?: string
    modelId?: string
    reasoningEffort?: string
    supportedOperations: string[]
    nativeResumeHandle?: string
    nativeDelegation?: ConversationNativeDelegation
}

export type RunnerInstance = Omit<SandboxInstance, 'grants' | 'state'> & {
    state: SandboxInstance['state'] | 'missing'
    availability: 'starting' | 'ready' | 'suspended' | 'stopped' | 'outcome-unknown'
    binding?: RunnerBinding
    nativeBinding?: RunnerBinding
    restartEpoch?: number
    restartQuiesced?: true
    restartContainerId?: string
    restartResumeHandle?: string
    nativePreparationFailure?: 'claude-sign-in-required'
    leaseExpiresAt: number
    profileScope?: string
}

export type RunnerInventory = {
    runnerId: string
    location: SandboxRunnerLocation
    profiles: RunnerProfile[]
    accepting: boolean
    capacity: number
    freeSlots: number
    activeInstances: number
    drained: boolean
    builtInAgent?: {
        capacity: number
        active: number
        routes: string[]
        environments?: Array<'shared' | 'dedicated'>
        dedicatedFreeSlots?: number
        models?: AgentLocalModelDescriptor[]
    }
}

export type RunnerControlRequest =
    | { kind: 'inventory' }
    | ({
        kind: 'file-lock'
        target: RunnerTarget
    } & WorkspaceLockOperation)
    | {
        kind: 'private-tool'
        target: RunnerTarget
        operationId: string
        expiresAt: number
        operation: AgentPrivateSandboxOperation
    }
    | {
        kind: 'launch'
        request: SandboxLaunchRequest
        launchExpiresAt: number
        leaseExpiresAt: number
    }
    | {
        kind: 'inspect' | 'suspend-writes' | 'interrupt'
        target: RunnerTarget
    }
    | {
        kind: 'stop'
        target: RunnerTarget
        clearState?: boolean
        cancellation?: {
            launchRequestId: string
            launchExpiresAt: number
        }
    }
    | {
        kind: 'renew'
        target: RunnerTarget
        leaseExpiresAt: number
    }
    | {
        kind: 'bind'
        target: RunnerTarget
        binding: RunnerBinding
    }
    | {
        kind: 'restart-native'
        target: RunnerTarget
        restartEpoch: number
        nativeSubagents: boolean
        interruptActive?: true
    }

export type RunnerControlReply =
    | {
        ok: true
        fileLocks: WorkspaceLockRow[]
        nextCursor?: string
    }
    | {
        ok: true
        privateTool: AgentPrivateSandboxResult
    }
    | {
        ok: true
        inventory: RunnerInventory
    }
    | {
        ok: true
        instance: RunnerInstance
    }
    | {
        ok: true
        cancellation: {
            target: RunnerTarget
            launchRequestId: string
        }
    }
    | {
        ok: false
        code: SandboxFailureCode
        error: string
    }

export const runnerSubjectToken = (runnerId: string): string => Buffer.from(runnerId, 'utf8').toString('hex')

export const runnerControlSubject = (runnerId: string): string => `conversation.runner.${runnerSubjectToken(runnerId)}.control`

export const runnerRegistrationSubject = (runnerId: string): string => `conversation.runner.${runnerSubjectToken(runnerId)}.register`
