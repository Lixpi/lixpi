import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    compositionAudience,
    compositionMode,
    CompositionGate,
    type CompositionChange,
    type CompositionMode,
    type CompositionPolicyPort,
    type CompositionProposal,
} from './composition-policy.ts'

const change = (): CompositionChange => ({
    action: 'visibility',
    entryId: 'publisher/example',
    revisions: [1, 2],
    previousAudience: { kind: 'workspace' },
    audience: { kind: 'public' },
    details: { digest: 'snapshot' },
})

const allow = (proposal: CompositionProposal) => ({
    proposalId: proposal.id,
    decision: 'approve' as const,
    expiresAt: Date.now() + 60_000,
})

const setup = (mode: CompositionMode = 'ask') => {
    const confirm = vi.fn(async (proposal: CompositionProposal) => allow(proposal))
    const commit = vi.fn(async () => 'saved')
    const port: CompositionPolicyPort = {
        workspaceId: 'workspace',
        requester: 'requester',
        attempt: 'attempt',
        originalIntent: 'Share this entry publicly',
        signal: new AbortController().signal,
        policy: async () => ({
            workspaceId: 'workspace',
            revision: 1,
            mode,
        }),
        authorize: async () => {},
        confirm,
    }

    return {
        port,
        commit,
        confirm,
        run: (read = async () => change()) => new CompositionGate(port).execute(read, commit),
    }
}

describe('Workspace composition policy', () => {
    it('defaults to human approval and rejects an ambiguous audience', async () => {
        expect(compositionMode('unexpected')).toBe('ask')
        expect(() => compositionAudience({
            kind: 'public',
            workspaceIds: ['private'],
        })).toThrow()
        expect(() => compositionAudience({
            kind: 'selected',
            workspaceIds: [],
        })).toThrow()
        const request = setup()
        await request.run()
        expect(request.confirm).toHaveBeenCalledWith(expect.objectContaining({
            change: change(),
            originalIntent: request.port.originalIntent,
        }))
    })

    it.each(['ask', 'review', 'full'] as const)('keeps deployment conflicts with the user in %s mode', async mode => {
        for (const deploymentInventoryComplete of [true, false]) {
            const request = setup(mode)
            await expect(request.run(async () => ({
                ...change(),
                action: 'prune',
                impact: {
                    deploymentInventoryComplete,
                    blockingDeployments: deploymentInventoryComplete ? ['shared-service'] : [],
                    ordinaryReferences: true,
                    force: true,
                },
            }))).rejects.toThrow('COMPOSITION_DEPLOYMENT_DECISION_REQUIRED')
            expect(request.confirm).not.toHaveBeenCalled()
            expect(request.commit).not.toHaveBeenCalled()
        }
    })

    it('rejects a publication racing a visibility approval', async () => {
        const request = setup()
        const original = change()
        request.port.confirm = async proposal => {
            original.revisions.push(3)

            return allow(proposal)
        }
        await expect(request.run(async () => original)).rejects.toThrow('COMPOSITION_PROPOSAL_CHANGED')
        expect(request.commit).not.toHaveBeenCalled()
    })

    it('rechecks authorization in full access', async () => {
        const request = setup('full')
        request.port.authorize = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('revoked'))
        await expect(request.run()).rejects.toThrow('revoked')
        expect(request.confirm).not.toHaveBeenCalled()
        expect(request.commit).not.toHaveBeenCalled()
    })

    it.each(['ask', 'review', 'full'] as const)('requires a human for force, repair and destruction in %s mode', async mode => {
        const request = setup(mode)
        request.port.confirm = vi.fn(async proposal => ({
            ...allow(proposal),
            decision: 'deny' as const,
        }))
        const changes: CompositionChange[] = [
            {
                ...change(),
                action: 'destroy',
            },
            {
                ...change(),
                action: 'upgrade',
                details: {
                    explicit: true,
                    repair: true,
                },
            },
            {
                ...change(),
                action: 'upgrade',
                details: { explicit: false },
            },
            {
                ...change(),
                action: 'prune',
                impact: {
                    ordinaryReferences: true,
                    deploymentInventoryComplete: true,
                    blockingDeployments: [],
                    force: true,
                },
            },
        ]

        for (const item of changes)
            await expect(request.run(async () => item)).rejects.toThrow('COMPOSITION_CHANGE_DENIED')

        expect(request.port.confirm).toHaveBeenCalledTimes(changes.length)
        expect(request.commit).not.toHaveBeenCalled()
    })

    it.each(['approve', 'deny', 'escalate', 'self', 'timeout'] as const)('handles an independent decision of %s', async decision => {
        const request = setup('review')
        request.port.review = async proposal => {
            if (decision === 'timeout')
                throw new Error('timeout')

            return {
                ...allow(proposal),
                reviewer: decision === 'self' ? proposal.requester : 'independent',
                readOnly: true,
                decision: decision === 'self' ? 'approve' : decision,
                reasons: 'Compared user instructions with the audience change.',
            }
        }

        if (decision === 'deny') {
            await expect(request.run()).rejects.toThrow('COMPOSITION_CHANGE_DENIED')
            expect(request.commit).not.toHaveBeenCalled()
        }
        else
            expect(await request.run()).toBe('saved')

        expect(request.confirm).toHaveBeenCalledTimes(decision === 'approve'
            || decision === 'deny'
            ? 0
            : 1)
    })

    it('invalidates a pending decision when the owner changes the mode', async () => {
        const request = setup()
        request.port.confirm = async proposal => {
            request.port.policy = async () => ({
                workspaceId: 'workspace',
                mode: 'full',
                revision: 2,
            })

            return allow(proposal)
        }
        await expect(request.run()).rejects.toThrow('COMPOSITION_PROPOSAL_CHANGED')
        expect(request.commit).not.toHaveBeenCalled()
    })
})
