import {
    RuntimeError,
    runtimeDigest,
    type RuntimeAction,
    type RuntimePrincipal,
    type RuntimeProposal,
} from './runtime-contracts.ts'
import {
    type RuntimeApprovals,
    type RuntimeAuthorization,
    type RuntimeClock,
    type RuntimeGrant,
} from './runtime-ports.ts'

// Permission and approval are separate questions. An approval never supplies a
// missing permission, and a permission never skips a required decision.
export class RuntimeAccess {
    constructor(
        private readonly authorization: RuntimeAuthorization,
        private readonly approvals: RuntimeApprovals,
        private readonly clock: RuntimeClock,
    ) {}

    async findGrant(
        principal: RuntimePrincipal,
        action: RuntimeAction,
        resource: Record<string, unknown>,
    ): Promise<RuntimeGrant | undefined> {
        const grant = await this.authorization.authorize({
            principal,
            action,
            resource,
        })

        return grant
            && grant.expiresAt > this.clock.now()
            ? grant
            : undefined
    }

    async authorize(
        principal: RuntimePrincipal,
        action: RuntimeAction,
        resource: Record<string, unknown>,
    ): Promise<RuntimeGrant> {
        const grant = await this.findGrant(
            principal,
            action,
            resource,
        )

        if (!grant)
            throw new RuntimeError(
                'RUNTIME_ACCESS_DENIED',
                'This action is not permitted.',
                { action },
            )

        return grant
    }

    // A person confirms by returning the digest of the proposal they were
    // shown. An agent's own confirmation counts for nothing, so its proposal
    // always goes to the workspace approval flow.
    async requireDecision(
        proposal: RuntimeProposal,
        confirmedDigest?: string,
    ): Promise<void> {
        const proposalDigest = runtimeDigest(proposal)

        if (proposal.principal.kind === 'user') {
            if (confirmedDigest !== proposalDigest)
                throw new RuntimeError(
                    'RUNTIME_CONFIRMATION_REQUIRED',
                    'Review and confirm the current proposal.',
                    {
                        proposal,
                        proposalDigest,
                    },
                )

            return
        }

        await this.requireAgentApproval(proposal)
    }

    async requireAgentApproval(proposal: RuntimeProposal): Promise<void> {
        if (proposal.principal.kind === 'user')
            return

        const proposalDigest = runtimeDigest(proposal)
        const decision = await this.approvals.decide({
            proposal,
            proposalDigest,
        })

        if (decision.state === 'denied')
            throw new RuntimeError(
                'RUNTIME_APPROVAL_DENIED',
                'The proposal was denied.',
                { proposalDigest },
            )

        if (
            decision.state !== 'approved'
            || decision.proposalDigest !== proposalDigest
            || decision.expiresAt <= this.clock.now()
        )
            throw new RuntimeError(
                'RUNTIME_APPROVAL_PENDING',
                'The proposal needs a current approval.',
                {
                    proposal,
                    proposalDigest,
                },
            )
    }
}
