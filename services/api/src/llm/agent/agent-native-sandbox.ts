import { createHash } from 'node:crypto'
import NatsService from '@lixpi/nats-service'
import {
    AGENT_OWNER_LEASE_MS,
    AGENT_PRIVATE_SANDBOX_FILE_PATTERN,
    AGENT_PRIVATE_SANDBOX_INPUT_BYTES,
    AGENT_PRIVATE_SANDBOX_NO_BILLING,
    AGENT_PRIVATE_SANDBOX_OUTPUT_BYTES,
    AGENT_PRIVATE_SANDBOX_SCRIPT_BYTES,
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    agentPrivateSandboxOperation,
    type AgentPrivateSandboxOperation,
    type AgentPrivateSandboxResult,
    type ConversationRun,
} from '@lixpi/constants'
import {
    executesBuiltInAgent,
    readAgentRunnerEnrollments,
} from '@lixpi/nats-subject-registry/agent-runner-enrollment'
import {
    type CapabilityAgentRegistration,
} from '@lixpi/capability-system/backend'
import { AccountRequestContext } from '../../services/account-request-context.ts'
import { RunnerAccountIdentity } from '../../services/runner-account-identity.ts'
import { getAgentRunnerCustomerId } from '../../services/account-orchestration-options.ts'
import { AgentExecutionScope } from './agent-execution-scope.ts'
import { AgentToolInvocation } from './agent-tool-invocation.ts'
import {
    nativeApprovalOperationId,
    type ConversationApprovals,
} from './conversation-approvals.ts'
import {
    type ConversationOwner,
} from './conversation-owner.ts'
import {
    conversationSessionState,
    type ConversationRepository,
} from './conversation-repository.ts'

const CONTROL_TIMEOUT_MS = 9_500
const CONTROL_ADMISSION_MS = 7_000
const hash = (values: unknown[]) => createHash('sha256').update(
    JSON.stringify(values),
).digest('hex')
const unavailable = () => new Error('AGENT_PRIVATE_SANDBOX_UNAVAILABLE')

type Target = {
    instanceId: string
    customerId: string
    organizationId: string
    workspaceId: string
    conversationId: string
    sessionGeneration: number
    participantId: string
}
type Control = (
    request: object,
    signal?: AbortSignal,
) => Promise<{
    ok: boolean
    instance?: Target & {
        availability: string
        launchRequestId: string
        profileId: string
    }
    privateTool?: AgentPrivateSandboxResult
} | null>

const configuredTransport = (identityKey: string): {
    customerId: string
    profileId: string
    control: Control
} | undefined => {
    const runnerId = process.env.AGENT_NATIVE_SANDBOX_RUNNER_ID
    const profileId = process.env.AGENT_NATIVE_SANDBOX_PROFILE_ID

    if (
        !runnerId
        || !profileId
    )
        return undefined

    const customerId = getAgentRunnerCustomerId(identityKey)
    const enrolled = readAgentRunnerEnrollments(process.env.NATS_AGENT_RUNNER_ENROLLMENTS).find(
        entry => entry.runnerId === runnerId
                && entry.profileIds.includes(profileId)
                && executesBuiltInAgent(entry, process.env)
                && (entry.location === 'lixpi-hosted' || entry.customerId === customerId),
    )
    const nats = NatsService.getInstance()

    if (
        !enrolled
        || !nats
    )
        return undefined

    const subject = `conversation.runner.${Buffer.from(runnerId, 'utf8').toString('hex')}.control`

    return {
        customerId,
        profileId,
        control: (request, signal) => nats.request(
            subject,
            request,
            CONTROL_TIMEOUT_MS,
            signal,
        ),
    }
}

export class AgentNativeSandbox {
    private launch?: {
        target: Target
        launchRequestId: string
        launchExpiresAt: number
    }
    private ready = false
    private outcomeUnknown = false
    private disposed = false
    private pending = Promise.resolve()

    static create(
        owner: ConversationOwner,
        run: ConversationRun,
        repository: ConversationRepository,
        approvals: ConversationApprovals,
    ): AgentNativeSandbox | undefined {
        const userId = owner.job.userId
        const account = RunnerAccountIdentity.current(userId) ?? AccountRequestContext.current()?.account

        if (account?.subject !== userId)
            return undefined

        const transport = configuredTransport(account.identityKey)

        return transport ? new AgentNativeSandbox(
            owner,
            run,
            repository,
            approvals,
            transport,
        ) : undefined
    }

    constructor(
        private readonly owner: ConversationOwner,
        private readonly run: ConversationRun,
        private readonly repository: Pick<ConversationRepository, 'commit'>,
        private readonly approvals: Pick<ConversationApprovals, 'registerNative' | 'waitForNativeDecision'>,
        private readonly transport: NonNullable<ReturnType<typeof configuredTransport>>,
    ) {}

    matches = (run: ConversationRun): boolean => run.runId === this.run.runId && run.continuationEpoch === this.run.continuationEpoch

    launchRequestId = async (): Promise<string> => {
        const meta = await this.owner.read()

        return this.requestId(conversationSessionState(meta).sessionGeneration)
    }

    private requestId(sessionGeneration: number): string {
        const {
            organizationId,
            workspaceId,
            conversationAssetId,
        } = this.owner.job

        return hash(
            [organizationId, workspaceId, conversationAssetId, sessionGeneration, this.run.runId, this.run.continuationEpoch, this.owner.ownerId, this.owner.epoch],
        )
    }

    private fence = async () => {
        if (this.disposed)
            throw unavailable()

        this.owner.abort.signal.throwIfAborted()
        const checks = await this.owner.fences(this.run.continuationEpoch)
        await this.repository.commit(checks)
        this.owner.abort.signal.throwIfAborted()

        return await this.owner.read()
    }

    private provision = async (): Promise<Target> => {
        const meta = await this.fence()

        if (
            this.ready
            && this.launch
        )
            return this.launch.target

        if (
            this.launch
            || meta.leaseExpiresAt === undefined
        )
            throw unavailable()

        const customerId = this.transport.customerId
        const sessionGeneration = conversationSessionState(meta).sessionGeneration
        const {
            organizationId,
            workspaceId,
            conversationAssetId: conversationId,
        } = this.owner.job
        const launchRequestId = this.requestId(sessionGeneration)
        const launchExpiresAt = Math.min(Date.now() + CONTROL_ADMISSION_MS, meta.leaseExpiresAt)
        const target = {
            instanceId: `sbx-${hash([customerId, launchRequestId]).slice(0, 32)}`,
            customerId,
            organizationId,
            workspaceId,
            conversationId,
            sessionGeneration,
            participantId: CONVERSATION_DEFAULT_PARTICIPANT_ID,
        }
        this.launch = {
            target,
            launchRequestId,
            launchExpiresAt,
        }
        const reply = await this.transport.control(
            {
                kind: 'launch',
                request: {
                    launchRequestId,
                    customerId,
                    organizationId,
                    workspaceId,
                    conversationId,
                    sessionGeneration,
                    participantId: target.participantId,
                    profileId: this.transport.profileId,
                    authMode: 'lixpi-metered',
                    billingPrincipalId: AGENT_PRIVATE_SANDBOX_NO_BILLING,
                    grants: [],
                    privateTools: true,
                },
                launchExpiresAt,
                leaseExpiresAt: Math.min(Date.now() + AGENT_OWNER_LEASE_MS, meta.leaseExpiresAt),
            },
            this.owner.abort.signal,
        )

        const instance = reply?.instance

        if (
            !reply?.ok
            || !instance
            || instance.profileId !== this.transport.profileId
            || instance.launchRequestId !== launchRequestId
            || Object.entries(target).some(([key, value]) => instance[key as keyof Target] !== value)
        )
            throw unavailable()

        this.ready = true

        return target
    }

    execute = async (input: AgentPrivateSandboxOperation) => {
        const previous = this.pending
        const pending = Promise.withResolvers<void>()
        this.pending = pending.promise
        await previous

        try {
            return await this.executeOnce(input)
        } finally {
            pending.resolve()
        }
    }

    private executeOnce = async (input: AgentPrivateSandboxOperation) => {
        const operation = agentPrivateSandboxOperation(input)

        if (
            !operation
            || this.outcomeUnknown
            || this.disposed
        )
            throw unavailable()

        const execution = AgentExecutionScope.current()

        if (
            execution.owner !== this.owner
            || execution.continuationEpoch !== this.run.continuationEpoch
        )
            throw unavailable()

        const effect = operation.kind === 'write' || operation.kind === 'script'
        await AgentExecutionScope.authorize(effect ? 'execute' : 'inspect', ['private-sandbox'])
        const toolInvocationId = AgentToolInvocation.current()
        const operationId = effect
            ? nativeApprovalOperationId(
                this.owner,
                this.run,
                toolInvocationId,
                operation,
            )
            : hash([this.owner.ownerId, this.owner.epoch, this.run.runId, this.run.continuationEpoch, toolInvocationId, operation])

        if (effect) {
            const approval = await this.approvals.registerNative({
                owner: this.owner,
                requesterUserId: this.owner.job.userId,
                operationId,
                toolInvocationId,
                operationDetails: operation,
                expectedContinuation: this.run.continuationEpoch,
                kind: operation.kind === 'write' ? 'file-change' : 'command-execution',
                preview: `${operation.kind === 'write' ? `Write /scratch/${operation.name}` : 'Run a shell script against private /scratch/input.txt'}\nOperation ${operationId}`,
            })

            if (
                !approval
                || !(await this.approvals.waitForNativeDecision(approval, this.owner.abort.signal))
            )
                return { status: 'approval-unavailable-or-denied' }
        }

        const target = await this.provision()
        const owner = await this.fence()
        const leaseExpiresAt = Math.min(Date.now() + AGENT_OWNER_LEASE_MS, owner.leaseExpiresAt ?? 0)
        const renewed = await this.transport.control(
            {
                kind: 'renew',
                target,
                leaseExpiresAt,
            },
            this.owner.abort.signal,
        )

        if (!renewed?.ok)
            throw unavailable()

        const current = await this.fence()

        try {
            const reply = await this.transport.control(
                {
                    kind: 'private-tool',
                    target,
                    operationId,
                    operation,
                    expiresAt: Math.min(
                        Date.now() + CONTROL_ADMISSION_MS,
                        current.leaseExpiresAt ?? 0,
                        leaseExpiresAt,
                    ),
                },
                this.owner.abort.signal,
            )
            const result = reply?.privateTool

            if (
                !reply?.ok
                || !result
                || typeof result.text !== 'string'
                || Buffer.byteLength(result.text) > AGENT_PRIVATE_SANDBOX_OUTPUT_BYTES
                || !Number.isInteger(result.exitCode)
            )
                throw unavailable()

            await this.fence()

            return {
                status: 'completed',
                text: result.text,
                exitCode: result.exitCode,
            }
        } catch {
            this.outcomeUnknown = true
            this.owner.abort.signal.throwIfAborted()

            return { status: 'outcome-unknown' }
        }
    }

    dispose = async (): Promise<void> => {
        this.disposed = true

        if (!this.launch)
            return

        const {
            target,
            launchRequestId,
            launchExpiresAt,
        } = this.launch

        try {
            await this.transport.control({
                kind: 'stop',
                target,
                clearState: true,
                cancellation: {
                    launchRequestId,
                    launchExpiresAt,
                },
            })
        } catch {
            // The runner independently expires and removes this attempt.
        }
    }

    tools = (): CapabilityAgentRegistration[] => {
        const file = {
            type: 'string',
            pattern: AGENT_PRIVATE_SANDBOX_FILE_PATTERN,
        }
        const text = {
            type: 'string',
            maxLength: AGENT_PRIVATE_SANDBOX_INPUT_BYTES,
        }
        const describe = (
            name: string,
            description: string,
            properties: Record<string, unknown>,
            intent: 'inspect' | 'execute',
            operation: (input: Readonly<Record<string, unknown>>) => AgentPrivateSandboxOperation,
        ): CapabilityAgentRegistration => ({
            kind: 'tool',
            name,
            description,
            schema: {
                type: 'object',
                additionalProperties: false,
                properties,
                required: Object.keys(properties),
            },
            operationFamilies: ['private-sandbox'],
            intent,
            execute: input => this.execute(
                operation(input),
            ),
        })

        return [
            describe(
                'list_private_files',
                'List text files in this attempt’s private scratch folder.',
                {},
                'inspect',
                () => ({ kind: 'list' }),
            ),
            describe(
                'read_private_file',
                'Read a text file from this attempt’s private scratch folder by its basename.',
                { name: file },
                'inspect',
                input => ({
                    kind: 'read',
                    name: input.name as string,
                }),
            ),
            describe(
                'write_private_file',
                'Ask for approval to write a text file by basename in this attempt’s private scratch folder.',
                {
                    name: file,
                    text: {
                        ...text,
                        maxLength: AGENT_PRIVATE_SANDBOX_OUTPUT_BYTES,
                    },
                },
                'execute',
                input => ({
                    kind: 'write',
                    name: input.name as string,
                    text: input.text as string,
                }),
            ),
            describe(
                'run_private_script',
                'Ask for approval to run a shell script on input text at /scratch/input.txt. Existing private files are read-only under /files. Return bounded output. Temporary script files expire when the command stops.',
                {
                    script: {
                        type: 'string',
                        minLength: 1,
                        maxLength: AGENT_PRIVATE_SANDBOX_SCRIPT_BYTES,
                    },
                    input: text,
                },
                'execute',
                input => ({
                    kind: 'script',
                    script: input.script as string,
                    input: input.input as string,
                }),
            ),
        ]
    }
}
