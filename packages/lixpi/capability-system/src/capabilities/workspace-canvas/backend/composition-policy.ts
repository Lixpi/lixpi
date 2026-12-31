import { createHash } from 'node:crypto'

export type CompositionMode = 'ask' | 'review' | 'full'

export type CompositionAudience =
    | { kind: 'workspace' }
    | {
        kind: 'selected'
        workspaceIds: string[]
    }
    | { kind: 'organization' }
    | { kind: 'public' }

export type CompositionPolicy = {
    workspaceId: string
    revision: number
    mode: CompositionMode
}

export type CompositionChange = {
    action: 'publish' | 'visibility' | 'upgrade' | 'prune' | 'deploy' | 'invoke' | 'transfer' | 'destroy'
    entryId: string
    revisions: number[]
    previousAudience?: CompositionAudience
    audience?: CompositionAudience
    details: Record<string, unknown>
    impact?: {
        blockingDeployments: string[]
        deploymentInventoryComplete: boolean
        ordinaryReferences: boolean
        force: boolean
    }
}

export type CompositionProposal = {
    id: string
    workspaceId: string
    requester: string
    attempt: string
    originalIntent: string
    policy: CompositionPolicy
    change: CompositionChange
}

type Decision = {
    proposalId: string
    decision: 'approve' | 'deny' | 'escalate'
    expiresAt: number
}

type IndependentReview = Decision & {
    reviewer: string
    readOnly: true
    reasons: string
}

export type CompositionPolicyPort = {
    workspaceId: string
    requester: string
    attempt: string
    originalIntent: string
    signal: AbortSignal
    policy: () => Promise<CompositionPolicy>
    authorize: (change: CompositionChange) => Promise<void>
    review?: (proposal: CompositionProposal) => Promise<IndependentReview | undefined>
    confirm: (proposal: CompositionProposal) => Promise<Decision | undefined>
}

export const compositionMode = (mode: unknown): CompositionMode => mode === 'review'
    || mode === 'full'
    ? mode
    : 'ask'

export const compositionAudience = (value: unknown): CompositionAudience => {
    if (
        !value
        || typeof value !== 'object'
    )
        throw new Error('INVALID_COMPOSITION_AUDIENCE')

    const input = value as Record<string, unknown>

    if (
        input.kind === 'workspace'
        || input.kind === 'public'
    ) {
        if (Object.keys(input).length !== 1)
            throw new Error('INVALID_COMPOSITION_AUDIENCE')

        return { kind: input.kind }
    }

    if (
        input.kind !== 'selected'
        || Object.keys(input).length !== 2
        || !Array.isArray(input.workspaceIds)
        || !input.workspaceIds.length
        || input.workspaceIds.some(id => typeof id !== 'string' || !id.trim() || id !== id.trim())
    )
        throw new Error('INVALID_COMPOSITION_AUDIENCE')

    return {
        kind: 'selected',
        workspaceIds: [...new Set<string>(input.workspaceIds)].sort(),
    }
}

// The module constructs changes from authorized records. Tool input never supplies
// the policy, reviewer, original instructions, history or deployment inventory.
export class CompositionGate {
    constructor(private readonly port: CompositionPolicyPort) {}

    private async capture(read: () => Promise<CompositionChange>): Promise<CompositionProposal> {
        this.port.signal.throwIfAborted()
        const policy = await this.port.policy()

        if (
            policy.workspaceId !== this.port.workspaceId
            || !Number.isSafeInteger(policy.revision)
            || policy.revision < 0
        )
            throw new Error('INVALID_COMPOSITION_POLICY')

        const change = await read()
        await this.port.authorize(change)

        if (change.action === 'prune') {
            const impact = change.impact

            if (
                !impact?.deploymentInventoryComplete
                || impact.blockingDeployments.length
            )
                throw new Error('COMPOSITION_DEPLOYMENT_DECISION_REQUIRED')

            if (
                impact.ordinaryReferences
                && !impact.force
            )
                throw new Error('COMPOSITION_FORCE_REQUIRED')
        }

        const snapshot = {
            workspaceId: this.port.workspaceId,
            requester: this.port.requester,
            attempt: this.port.attempt,
            originalIntent: this.port.originalIntent,
            policy: {
                ...policy,
                mode: compositionMode(policy.mode),
            },
            change,
        }
        const serialized = JSON.stringify(snapshot)

        return {
            ...JSON.parse(serialized),
            id: createHash('sha256').update(serialized).digest('hex'),
        }
    }

    private valid(
        proposal: CompositionProposal,
        result?: Decision,
    ): result is Decision {
        return result?.proposalId === proposal.id && Number.isFinite(result.expiresAt) && result.expiresAt > Date.now()
    }

    private async decide(proposal: CompositionProposal): Promise<Decision> {
        if (
            proposal.policy.mode === 'review'
            && proposal.originalIntent.trim()
            && this.port.review
        ) {
            const review = await this.port.review(
                structuredClone(proposal),
            ).catch(() => undefined)
            this.port.signal.throwIfAborted()

            if (
                review
                && review.reviewer
                && review.reviewer !== proposal.requester
                && review.readOnly === true
                && review.reasons?.trim()
                && this.valid(proposal, review)
                && (review.decision === 'approve' || review.decision === 'deny')
            )
                return review
        }

        const result = await this.port.confirm(
            structuredClone(proposal),
        )

        if (!this.valid(proposal, result))
            throw new Error('COMPOSITION_APPROVAL_REQUIRED')

        return result
    }

    // The writer must include the returned snapshot's revision fences in its
    // transaction. Re-reading alone cannot exclude changes racing the write.
    async execute<T>(
        read: () => Promise<CompositionChange>,
        commit: (proposal: CompositionProposal) => Promise<T>,
    ): Promise<T> {
        const initial = await this.capture(read)
        const needsInstruction = initial.change.action === 'upgrade' && (initial.change.details.explicit !== true || initial.change.details.repair === true)
            || initial.change.action === 'destroy'
            || initial.change.action === 'prune' && initial.change.impact?.force
        const decision = needsInstruction
            ? await this.port.confirm(
                structuredClone(initial),
            )
            : initial.policy.mode === 'full'
                ? undefined
                : await this.decide(initial)

        if (
            needsInstruction
            && !this.valid(initial, decision)
        )
            throw new Error('COMPOSITION_APPROVAL_REQUIRED')

        if (
            decision
            && decision.decision !== 'approve'
        )
            throw new Error('COMPOSITION_CHANGE_DENIED')

        const current = await this.capture(read)
        this.port.signal.throwIfAborted()

        if (
            current.id !== initial.id
            || (decision && !this.valid(current, decision))
        )
            throw new Error('COMPOSITION_PROPOSAL_CHANGED')

        return commit(current)
    }
}
