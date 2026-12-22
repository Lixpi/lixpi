import { describe, expect, it, vi } from 'vitest'
import {
    type CompositionProposal,
} from '@lixpi/capability-system/backend'
import { type ConversationAttemptIdentity } from '@lixpi/constants'
import { ConversationApprovals, nativeApprovalOperationId } from './conversation-approvals.ts'
import { conversationSessionKeys } from './conversation-repository.ts'
import { createConversationExecutionFixture } from './conversation-test-support.ts'

const identity: ConversationAttemptIdentity = {
    participantId: 'codex',
    attemptId: 'attempt-1',
    sessionGeneration: 1,
    ownershipEpoch: 3,
    ownerId: 'native-execution',
}
const request = {
    protocolVersion: 1,
    workspaceId: 'workspace',
    conversationAssetId: 'conversation',
    sessionGeneration: 1,
} as const
const approval = {
    approvalId: 'approval_request_123456',
    kind: 'command-execution',
    preview: 'git status',
} as const
const target = {
    ...request,
    organizationId: 'org',
    requesterUserId: 'bob',
    identity,
}
const rejected = {
    status: 'rejected',
    error: { code: 'CONVERSATION_APPROVAL_UNAVAILABLE' },
}
const response = (decision: 'allow' | 'deny' = 'allow') => ({
    ...request,
    kind: 'respond',
    approvalId: approval.approvalId,
    decision,
})

const setup = async () => {
    const fixture = await createConversationExecutionFixture()
    const meta = (await fixture.owner.read())
    const pk = fixture.partition
    const executionKey = `${pk}|${conversationSessionKeys.execution(identity.participantId)}`
    const revoked = new Set<string>()
    fixture.database.rows.set(`${pk}|META`, {
        ...meta,
        ownerUserId: 'alice',
        pk,
        sk: 'META',
    })
    const execution = {
        ...identity,
        pk,
        sk: conversationSessionKeys.execution(identity.participantId),
        activeAttemptId: identity.attemptId,
        leaseExpiresAt: fixture.clock.now + 120_000,
        revision: 1,
    }
    fixture.database.rows.set(executionKey, execution)
    const service = new ConversationApprovals(fixture.repository, {
        authorize: async (workspaceId, userId) => {
            if (revoked.has(userId))
                throw new Error('CONVERSATION_WORKSPACE_ACCESS_DENIED')

            return {
                workspaceId,
                userId,
                organizationId: 'org',
                fences: [],
            }
        },
        now: () => fixture.clock.now,
    })

    expect(await service.open(target, approval)).toMatchObject({ expiresAt: 46_000 })

    return {
        fixture,
        service,
        revoked,
        execution,
        executionKey,
    }
}

describe('attempt-scoped native approvals', () => {
    it('exposes the exact server proposal and consumes the external human decision only once', async () => {
        const { service } = await setup()
        const proposal: CompositionProposal = {
            id: 'fixture-proposal',
            workspaceId: 'workspace',
            requester: 'codex',
            attempt: identity.attemptId,
            originalIntent: 'Share the defined service with this workspace.',
            policy: {
                workspaceId: 'workspace',
                revision: 1,
                mode: 'ask',
            },
            change: {
                action: 'publish',
                entryId: 'fixture/service',
                revisions: [1],
                audience: { kind: 'workspace' },
                details: { configuration: 'reviewed' },
            },
        }
        const decision = service.confirmComposition(target, proposal, new AbortController().signal, async () => {})
        let compositionApproval: string | undefined

        await vi.waitFor(async () => {
            const listed = await service.browser({
                ...request,
                kind: 'list',
            }, 'bob')

            if (listed.status !== 'ok')
                throw new Error('Approval list unavailable')

            const pending = listed.approvals.find(item => item.kind === 'composition-change')
            expect(pending?.operationDetails).toEqual({
                kind: 'composition-change',
                summary: 'Composition publish: fixture/service',
                proposal: JSON.stringify(proposal),
            })
            compositionApproval = pending!.approvalId
        })
        expect(await service.browser({
            ...request,
            kind: 'respond',
            approvalId: compositionApproval!,
            decision: 'allow',
        }, 'bob')).toEqual({ status: 'accepted' })
        await expect(decision).resolves.toEqual({
            proposalId: proposal.id,
            decision: 'approve',
            expiresAt: 46_000,
        })
        expect(await service.take(target, compositionApproval!)).toEqual({ decision: 'deny' })
    })

    it.each(['alice', 'bob'])('lets %s inspect and decide the outstanding action once', async user => {
        const { service } = await setup()
        const listed = await service.browser({
            ...request,
            kind: 'list',
        }, user)
        expect(listed).toEqual({
            status: 'ok',
            approvals: [{
                ...approval,
                participantId: 'codex',
                attemptId: 'attempt-1',
                expiresAt: 46_000,
            }],
        })
        expect(await service.browser(response(), user)).toEqual({ status: 'accepted' })
        expect(await service.browser(response(), user)).toEqual({ status: 'accepted' })
        expect(await service.browser(response('deny'), user)).toMatchObject({
            status: 'rejected',
            error: { code: 'CONVERSATION_APPROVAL_ALREADY_DECIDED' },
        })
        expect(await service.take(target, approval.approvalId)).toEqual({ decision: 'allow' })
        expect(await service.take(target, approval.approvalId)).toEqual({ decision: 'deny' })
    })

    it('routes allowlisted commands to the active task assigner and keeps external changes in human review', async () => {
        const {
            fixture,
            service,
        } = await setup()
        const pk = fixture.partition
        const taskId = 'delegate-review'
        const taskKey = conversationSessionKeys.task(taskId)
        const assignmentKey = conversationSessionKeys.intent(1)
        await fixture.repository.commit([
            fixture.repository.put(
                pk,
                taskKey,
                {
                    taskId,
                    sessionGeneration: 1,
                    state: 'running',
                    assigneeParticipantId: identity.participantId,
                    currentAttemptId: identity.attemptId,
                    delegatorParticipantId: 'lixpi',
                    assignmentIntentSeq: 1,
                },
            ),
            fixture.repository.put(
                pk,
                assignmentKey,
                {
                    actorUserId: 'bob',
                    taskId,
                    sessionGeneration: 1,
                },
            ),
        ])
        const current = (await fixture.owner.read())
        fixture.database.rows.set(`${pk}|META`, {
            ...current,
            pk,
            sk: 'META',
            sessionIntentSeq: 1,
        })
        const routed = {
            ...approval,
            approvalId: 'approval_to_task_assigner_123',
        }
        const requester = {
            ...target,
            taskId,
        }
        const approver = {
            ...request,
            organizationId: 'org',
            participantId: 'lixpi',
            userId: 'bob',
            fences: () => fixture.owner.fences(),
        }
        expect(await service.open(requester, routed)).toHaveProperty('expiresAt')
        expect(await fixture.repository.read(pk, conversationSessionKeys.intent(2))).toMatchObject({
            kind: 'deliver-peer-message',
            participantId: 'lixpi',
        })
        expect(await service.inspectAsAssigner(approver, routed.approvalId)).toMatchObject({
            approvals: [{
                approvalRef: routed.approvalId,
                taskRef: taskId,
                preview: 'git status',
            }],
        })
        expect(await service.respondAsAssigner(
            {
                ...approver,
                participantId: 'another-agent',
            },
            routed.approvalId,
            'allow',
        )).toMatchObject(rejected)
        expect(await service.respondAsAssigner(
            approver,
            routed.approvalId,
            'allow',
        )).toEqual({ status: 'accepted' })
        expect(await service.take(requester, routed.approvalId)).toEqual({ decision: 'allow' })
        expect(await service.take(requester, routed.approvalId)).toEqual({ decision: 'deny' })

        const file = {
            approvalId: 'approval_file_to_human_123',
            kind: 'file-change' as const,
            preview: '/workspace/file.txt',
        }
        expect(await service.open(requester, file)).toHaveProperty('expiresAt')
        expect(await service.inspectAsAssigner(approver, file.approvalId)).toEqual({
            status: 'ok',
            approvals: [],
        })
        expect(await service.browser({
            ...response(),
            approvalId: file.approvalId,
        }, 'alice')).toEqual({ status: 'accepted' })
    })

    it('retires a request canceled by Codex without granting an action', async () => {
        const { service } = await setup()
        await service.cancel(target, approval.approvalId)
        expect(await service.browser({
            ...request,
            kind: 'list',
        }, 'alice')).toEqual({
            status: 'ok',
            approvals: [],
        })
        expect(await service.browser(response(), 'bob')).toMatchObject(rejected)
        expect(await service.take(target, approval.approvalId)).toEqual({ decision: 'deny' })
    })

    it('claims an allowed result once when two authenticated takes race', async () => {
        const { service } = await setup()
        expect(await service.browser(response(), 'alice')).toEqual({ status: 'accepted' })
        const results = await Promise.all([
            service.take(target, approval.approvalId),
            service.take(target, approval.approvalId),
        ])
        expect(results.map(result => result.decision).sort()).toEqual(['allow', 'deny'])
    })


    it('keeps the preview private and rejects a revoked grant before and after an answer', async () => {
        const {
            service,
            revoked,
        } = await setup()
        expect(await service.browser({
            ...request,
            kind: 'list',
        }, 'other-editor')).toEqual({
            status: 'ok',
            approvals: [],
        })
        expect(await service.browser(response(), 'other-editor')).toMatchObject(rejected)
        revoked.add('alice')
        expect(await service.browser(response(), 'alice')).toMatchObject(rejected)
        expect(await service.browser(response(), 'bob')).toEqual({ status: 'accepted' })
        revoked.add('bob')
        expect(await service.take(target, approval.approvalId)).toEqual({ decision: 'deny' })
    })

    it.each(['expired', 'stale-owner', 'disconnected', 'clear'])('denies after %s', async reason => {
        const {
            service,
            fixture,
            execution,
            executionKey,
        } = await setup()
        expect(await service.browser(response(), 'bob')).toEqual({ status: 'accepted' })

        if (reason === 'expired')
            fixture.clock.now = 46_000
        else if (reason === 'clear') {
            const rowKey = `${fixture.partition}|META`
            const meta = fixture.database.rows.get(rowKey)
            fixture.database.rows.set(rowKey, {
                ...meta,
                sessionClosedAt: fixture.clock.now,
                sessionClearRequestedAt: fixture.clock.now,
            })
        } else
            fixture.database.rows.set(executionKey, {
                ...execution,
                ...(reason === 'stale-owner' ? { ownershipEpoch: identity.ownershipEpoch + 1 } : { recoveryUntil: null }),
            })

        expect(await service.browser(response(), 'bob')).toMatchObject(rejected)
        expect(await service.take(target, approval.approvalId)).toEqual({ decision: 'deny' })
    })
})

const nativeFixture = async () => {
    const fixture = await createConversationExecutionFixture()
    const stored = await fixture.owner.read()
    fixture.database.rows.set(`${fixture.partition}|META`, {
        ...stored,
        ownerUserId: 'alice',
        pk: fixture.partition,
        sk: 'META',
    })
    const revoked = new Set<string>()
    const service = new ConversationApprovals(fixture.repository, {
        authorize: async (workspaceId, userId) => {
            if (revoked.has(userId))
                throw new Error('CONVERSATION_WORKSPACE_ACCESS_DENIED')

            return {
                workspaceId,
                userId,
                organizationId: 'org',
                fences: [],
            }
        },
        now: () => fixture.clock.now,
    })
    const toolInvocationId = 'accepted-tool-call'
    const operationDetails = {
        kind: 'script' as const,
        script: 'printf "%%s" "$1"',
        input: 'private input',
    }
    const operationId = nativeApprovalOperationId(fixture.owner, stored.run!, toolInvocationId, operationDetails)
    const input = {
        owner: fixture.owner,
        requesterUserId: fixture.owner.job.userId,
        operationId,
        toolInvocationId,
        operationDetails,
        kind: 'command-execution' as const,
        preview: `Run a shell script against private /scratch/input.txt\nOperation ${operationId}`,
        expectedContinuation: stored.run!.continuationEpoch,
    }
    const registration = (await service.registerNative(input))!
    expect(registration?.expiresAt).toBe(46_000)

    return {
        fixture,
        service,
        revoked,
        input,
        registration,
    }
}

describe('built-in Lixpi private scratch approval', () => {
    it.each(['alice', 'user'])('allows %s to decide the exact script operation once', async approver => {
        const {
            service,
            registration,
            input,
        } = await nativeFixture()
        const {
            approvalId,
            owner,
            target,
        } = registration
        expect((await service.registerNative(input))?.approvalId).toBe(approvalId)
        expect(await service.registerNative({
            ...input,
            requesterUserId: 'other-editor',
        })).toBeUndefined()
        expect(await service.browser({
            ...request,
            kind: 'list',
        }, approver)).toMatchObject({
            status: 'ok',
            approvals: [{
                approvalId,
                participantId: 'lixpi',
                attemptId: target.identity.attemptId,
                preview: input.preview,
                operationDetails: input.operationDetails,
            }],
        })
        expect(await service.browser({
            ...response(),
            approvalId,
        }, 'other-editor')).toMatchObject(rejected)
        expect(await service.browser({
            ...response(),
            approvalId,
        }, approver)).toEqual({ status: 'accepted' })
        const changed = {
            ...registration,
            target: {
                ...target,
                identity: {
                    ...target.identity,
                    native: {
                        ...target.identity.native!,
                        operationId: 'b'.repeat(64),
                    },
                },
            },
        }
        expect(await service.waitForNativeDecision(changed, owner.abort.signal)).toBe(false)
        expect(await service.waitForNativeDecision(registration, owner.abort.signal)).toBe(true)
        expect(await service.waitForNativeDecision(registration, owner.abort.signal)).toBe(false)
    })

    it('accepts the sandbox leaf policy without accepting a path or unrelated preview digest', async () => {
        const {
            service,
            input,
            fixture,
        } = await nativeFixture()
        const operationDetails = {
            kind: 'write' as const,
            name: 'notes.md',
            text: 'updated draft',
        }
        const operationId = nativeApprovalOperationId(input.owner, (await fixture.owner.read()).run!, input.toolInvocationId, operationDetails)
        const proposal = {
            ...input,
            operationId,
            operationDetails,
            kind: 'file-change' as const,
        }
        expect(await service.registerNative({
            ...proposal,
            preview: `Write /scratch/notes.md\nOperation ${operationId}`,
        })).toBeDefined()
        expect(await service.registerNative({
            ...proposal,
            operationDetails: {
                ...operationDetails,
                text: 'changed after hashing',
            },
            preview: `Write /scratch/notes.md\nOperation ${operationId}`,
        })).toBeUndefined()
        expect(await service.registerNative({
            ...proposal,
            preview: `Write /scratch/../notes.md\nOperation ${operationId}`,
        })).toBeUndefined()
        expect(await service.registerNative({
            ...proposal,
            preview: `Write /scratch/notes.md\nOperation ${input.operationId}`,
        })).toBeUndefined()
    })

    it.each(['expiry', 'cancellation', 'grant revocation', 'continuation change', 'owner epoch change', 'run change'])('denies an accepted script after %s', async change => {
        const {
            fixture,
            service,
            registration,
            revoked,
        } = await nativeFixture()
        const controller = new AbortController()
        expect(await service.browser({
            ...response(),
            approvalId: registration.approvalId,
        }, 'alice')).toEqual({ status: 'accepted' })

        if (change === 'expiry')
            fixture.clock.now = registration.expiresAt
        else if (change === 'cancellation')
            controller.abort()
        else if (change === 'grant revocation')
            revoked.add('alice')
        else {
            const key = `${fixture.partition}|META`
            const meta = await fixture.owner.read()
            fixture.database.rows.set(key, {
                ...meta,
                pk: fixture.partition,
                sk: 'META',
                epoch: change === 'owner epoch change' ? meta.epoch + 1 : meta.epoch,
                run: {
                    ...meta.run!,
                    runId: change === 'run change' ? 'replacement-run' : meta.run!.runId,
                    continuationEpoch: change === 'continuation change' ? meta.run!.continuationEpoch + 1 : meta.run!.continuationEpoch,
                },
            })
        }

        expect(await service.waitForNativeDecision(registration, controller.signal)).toBe(false)
    })
})
