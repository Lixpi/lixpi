import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { type ConversationRun } from '@lixpi/constants'
import { AgentExecutionScope, type AgentExecution } from './agent-execution-scope.ts'
import { AgentNativeSandbox } from './agent-native-sandbox.ts'
import { AgentToolInvocation } from './agent-tool-invocation.ts'
import { type NativeApprovalInput, type NativeApprovalRegistration } from './conversation-approvals.ts'
import { type ConversationOwner } from './conversation-owner.ts'

const fixture = () => {
    const run = {
        runId: 'run-1',
        continuationEpoch: 3,
    } as ConversationRun
    const owner = {
        job: {
            userId: 'user-for-approval',
            organizationId: 'org',
            workspaceId: 'workspace',
            conversationAssetId: 'conversation',
        },
        ownerId: 'owner-a',
        epoch: 2,
        abort: new AbortController(),
        fences: vi.fn(async () => []),
        read: async () => ({
            leaseExpiresAt: Date.now() + 30_000,
            sessionGeneration: 7,
        }),
    } as unknown as ConversationOwner
    const execution = {
        owner,
        continuationEpoch: run.continuationEpoch,
        permissions: { allowedOperationFamilies: ['private-sandbox'] },
    } as AgentExecution
    const approval = {
        registerNative: vi.fn(async (_input: NativeApprovalInput) => ({}) as NativeApprovalRegistration),
        waitForNativeDecision: vi.fn(async () => true),
    }
    const control = vi.fn<ConstructorParameters<typeof AgentNativeSandbox>[4]['control']>()
    const sandbox = new AgentNativeSandbox(
        owner, run, { commit: vi.fn(async () => undefined) }, approval, {
            customerId: 'customer',
            profileId: 'private',
            control,
        },
    )
    const script = {
        kind: 'script' as const,
        script: 'sed "s/one/two/" input.txt',
        input: 'one',
    }
    const execute = () => AgentExecutionScope.run(execution, () => AgentToolInvocation.run('tool-call', () => sandbox.execute(script)))

    return {
        approval,
        control,
        execute,
        owner,
        sandbox,
        script,
    }
}

describe('built-in agent private scratch approval', () => {
    it('requires approval before provisioning or passing pasted text to the trusted runner', async () => {
        const {
            approval,
            control,
            execute,
            script,
        } = fixture()
        approval.waitForNativeDecision.mockResolvedValueOnce(false)

        expect(await execute()).toEqual({ status: 'approval-unavailable-or-denied' })
        expect(control).not.toHaveBeenCalled()
        expect(approval.registerNative.mock.calls[0][0]).toMatchObject({
            requesterUserId: 'user-for-approval',
            kind: 'command-execution',
            operationId: expect.stringMatching(/^[a-f0-9]{64}$/),
            preview: expect.stringMatching(/^Run a shell script against private \/scratch\/input\.txt\nOperation /),
            toolInvocationId: 'tool-call',
            operationDetails: script,
        })
    })

    it('sends the reviewed operation with a fenced attempt and cleans up after losing the effect reply', async () => {
        const {
            approval,
            control,
            execute,
            owner,
            sandbox,
            script,
        } = fixture()
        control.mockImplementationOnce(async payload => {
            const request = (payload as { request: Record<string, unknown> }).request
            const instanceId = `sbx-${createHash('sha256').update(JSON.stringify([request.customerId, request.launchRequestId])).digest('hex').slice(0, 32)}`

            return {
                ok: true,
                instance: {
                    ...request,
                    instanceId,
                    availability: 'starting',
                } as NonNullable<Awaited<ReturnType<typeof control>>>['instance'],
            }
        }).mockResolvedValueOnce({ ok: true }).mockRejectedValueOnce(new Error('reply lost')).mockResolvedValueOnce({ ok: true })

        const reservedLaunch = await sandbox.launchRequestId()
        expect(await execute()).toEqual({ status: 'outcome-unknown' })
        expect(control.mock.calls[0][0]).toMatchObject({ request: { launchRequestId: reservedLaunch } })
        const effect = control.mock.calls[2][0]
        expect(effect).toMatchObject({
            kind: 'private-tool',
            target: {
                organizationId: 'org',
                workspaceId: 'workspace',
                sessionGeneration: 7,
            },
            operation: script,
            operationId: approval.registerNative.mock.calls[0][0].operationId,
        })
        expect(owner.fences).toHaveBeenCalledWith(3)
        await expect(execute()).rejects.toThrow('AGENT_PRIVATE_SANDBOX_UNAVAILABLE')
        await sandbox.dispose()
        expect(control.mock.calls[3][0]).toMatchObject({
            kind: 'stop',
            clearState: true,
        })
    })
})

