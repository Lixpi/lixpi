import { createHash } from 'node:crypto'
import {
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    type ConversationInheritedLeadStatus,
    type ConversationParticipant,
    type ConversationSessionAcknowledgement,
    type ConversationSessionActor,
    type ConversationSessionCommandRequest,
} from '@lixpi/constants'
import { isTransactionConditionalCheckFailure } from '@lixpi/dynamodb-service'
import {
    conversationSessionKeys,
    conversationSessionLifecycle,
    conversationSessionState,
    pendingConversationLead,
    type ConversationInheritedLead,
    type ConversationMeta,
    type ConversationPendingLeadChange,
    type ConversationRepository,
    type ConversationStoredSessionIntent,
    type WorkspaceAgentLeadTemplate,
} from './conversation-repository.ts'
type ConversationAddress = Pick<ConversationSessionCommandRequest, 'workspaceId' | 'conversationAssetId'>

export type ConversationLeadInheritancePorts = {
    command: (
        request: ConversationSessionCommandRequest,
        actor: ConversationSessionActor,
        inheritedCommandId: string,
    ) => Promise<ConversationSessionAcknowledgement>
    now: () => number
}

// A launch waiting for one of these is still expected to start on its own.
// Any other waiting reason reads as failed until the launch recovers.
const startingReasons = new Set([
    'CONVERSATION_LAUNCH_OUTCOME_UNKNOWN',
    'CONVERSATION_NATIVE_BINDING_PENDING',
    'CONVERSATION_LAUNCH_COMMIT_RETRY',
    'CONVERSATION_LAUNCH_RESERVATION_RETRY',
    'CONVERSATION_HOSTED_RUNNER_CAPACITY_UNAVAILABLE',
    'CONVERSATION_RUNNER_CAPACITY_UNAVAILABLE',
])

// Refusals that a later attempt can pass, such as a concurrent change or a
// runner binding that has not been verified yet.
const retryableRefusals = new Set([
    'CONVERSATION_BUSY',
    'STALE_CONVERSATION_LEAD',
    'STALE_CONVERSATION_SESSION',
    'CONVERSATION_PARTICIPANT_EXISTS',
    'CONVERSATION_PARTICIPANT_UNAVAILABLE',
    'CONVERSATION_INHERITED_LEAD_SUPERSEDED',
])

const leadEnded = 'CONVERSATION_INHERITED_LEAD_ENDED'
const workspaceDefaultsPrefix = 'AGENT_DEFAULT#'

const reasonCode = (reason: string | undefined): string => reason
    && /^CONVERSATION_[A-Z_]{1,80}$/u.test(reason)
    ? reason
    : 'CONVERSATION_LAUNCH_UNCONFIRMED'

const digest = (value: unknown): string => createHash('sha256').update(
    JSON.stringify(value),
).digest('hex')

export const planConnectedLeadChange = (
    meta: ConversationMeta,
    commandId: string,
    template: WorkspaceAgentLeadTemplate,
    existingParticipantId?: string,
): ConversationPendingLeadChange => {
    const {
        leadRevision,
        sessionGeneration,
    } = conversationSessionState(meta)
    const id = digest(['connected-lead', meta.conversationAssetId, sessionGeneration, commandId]).slice(0, 32)

    return {
        participantId: existingParticipantId ?? `lead-${id}`,
        commandId: `connected-lead-${id}`,
        template,
        expectedLeadRevision: leadRevision,
        sessionGeneration,
    }
}

// Launches a session's requested lead and promotes it when it is available.
// Each step uses a stable command ID, so repeating it after a lost reply or
// a crash returns the original acknowledgement.
export class ConversationLeadInheritance {
    constructor(
        private readonly repository: ConversationRepository,
        private readonly ports: ConversationLeadInheritancePorts,
    ) {}

    plan(
        conversationAssetId: string,
        template: WorkspaceAgentLeadTemplate,
    ): ConversationInheritedLead {
        const id = digest(['inherited-lead', conversationAssetId]).slice(0, 32)

        return {
            participantId: `lead-${id}`,
            commandId: `inherit-lead-${id}`,
            template,
        }
    }

    async describe(
        pk: string,
        meta: ConversationMeta,
        lead = pendingConversationLead(meta),
    ): Promise<ConversationInheritedLeadStatus | undefined> {
        if (!lead)
            return undefined

        const status = {
            participantId: lead.participantId,
            displayName: lead.template.displayName,
            harness: lead.template.harness,
        }

        const session = conversationSessionState(meta)
        const pending = meta.pendingLeadChange
        const superseded = pending?.commandId === lead.commandId
            && (pending.expectedLeadRevision !== session.leadRevision || pending.sessionGeneration !== session.sessionGeneration)
        const failure = superseded ? 'CONVERSATION_INHERITED_LEAD_SUPERSEDED' : lead.failedReason

        if (failure)
            return {
                ...status,
                state: 'failed',
                reason: failure,
            }

        const participant = await this.repository.read<ConversationParticipant>(
            pk,
            conversationSessionKeys.participant(lead.participantId),
        )
        const reason = await this.failure(
            pk,
            meta,
            lead,
            participant,
        )

        return reason
            ? {
                ...status,
                state: 'failed',
                reason,
            }
            : {
                ...status,
                state: 'pending',
            }
    }

    // Takes the next step for the owner: request the launch if it has not
    // been admitted, or promote the participant once it is available.
    async advance(
        address: ConversationAddress,
        pk: string,
        meta: ConversationMeta,
        userId: string,
    ): Promise<void> {
        const lead = pendingConversationLead(meta)

        if (
            !lead
            || lead.failedReason
            || userId !== meta.ownerUserId
            || conversationSessionLifecycle(meta) !== 'active'
        )
            return

        const session = conversationSessionState(meta)
        const pending = meta.pendingLeadChange
        const actor: ConversationSessionActor = {
            kind: 'user',
            userId,
        }
        const base = {
            protocolVersion: 1 as const,
            workspaceId: address.workspaceId,
            conversationAssetId: address.conversationAssetId,
            sessionGeneration: session.sessionGeneration,
        }
        const participant = await this.repository.read<ConversationParticipant>(
            pk,
            conversationSessionKeys.participant(lead.participantId),
        )

        if (!participant) {
            const { template } = lead
            const acknowledgement = await this.ports.command(
                {
                    ...base,
                    commandId: lead.commandId,
                    command: {
                        kind: 'request-child',
                        parentParticipantId: CONVERSATION_DEFAULT_PARTICIPANT_ID,
                        childParticipantId: lead.participantId,
                        harness: template.harness,
                        displayName: template.displayName,
                        ...(template.runnerId
                            && template.profileId
                            && {
                                runnerId: template.runnerId,
                                profileId: template.profileId,
                            }),
                        ...(template.fileGrants?.length && { fileGrants: template.fileGrants }),
                        ...(template.expectedAuthMode && { expectedAuthMode: template.expectedAuthMode }),
                    },
                },
                actor,
                lead.commandId,
            )

            if (
                acknowledgement.status === 'rejected'
                && !retryableRefusals.has(acknowledgement.error.code)
            )
                await this.fail(
                    pk,
                    lead,
                    acknowledgement.error.code,
                )

            return
        }

        if (
            participant.state !== 'available'
            || participant.sessionGeneration !== session.sessionGeneration
            || participant.spawnedBy?.commandId !== lead.commandId
        )
            return

        const acknowledgement = await this.ports.command(
            {
                ...base,
                commandId: `${lead.commandId}-promote-${session.leadRevision}`,
                command: {
                    kind: 'promote',
                    participantId: lead.participantId,
                    expectedLeadRevision: session.leadRevision,
                },
            },
            actor,
            lead.commandId,
        )

        if (
            acknowledgement.status === 'rejected'
            && !retryableRefusals.has(acknowledgement.error.code)
        )
            await this.fail(
                pk,
                lead,
                acknowledgement.error.code,
            )
    }

    // A waiting launch reads as failed while it waits for anything other than
    // capacity. The state is derived on every read, so a launch that recovers
    // later is promoted on the next step.
    private async failure(
        pk: string,
        meta: ConversationMeta,
        lead: ConversationInheritedLead,
        participant: ConversationParticipant | undefined,
    ): Promise<string | undefined> {
        if (!participant)
            return undefined

        if (
            participant.sessionGeneration !== conversationSessionState(meta).sessionGeneration
            || participant.spawnedBy?.commandId !== lead.commandId
            || participant.state === 'terminating'
            || participant.state === 'terminated'
        )
            return leadEnded

        const launchSeq = participant.spawnedBy?.launchIntentSeq

        if (
            participant.state !== 'requested'
            || launchSeq === undefined
        )
            return undefined

        const intent = await this.repository.read<ConversationStoredSessionIntent>(
            pk,
            conversationSessionKeys.intent(launchSeq),
        )

        if (intent?.state === 'cancelled')
            return reasonCode(intent.reason)

        return intent?.state === 'waiting'
            && !startingReasons.has(intent.reason ?? '')
            ? reasonCode(intent.reason)
            : undefined
    }

    private async fail(
        pk: string,
        lead: ConversationInheritedLead,
        reason: string,
    ): Promise<void> {
        const meta = await this.repository.read<ConversationMeta>(pk, 'META')

        if (!meta)
            return

        const field = meta.pendingLeadChange ? 'pendingLeadChange' : 'inheritedLead'
        const current = meta[field]

        if (
            current?.participantId !== lead.participantId
            || current.failedReason
        )
            return

        try {
            await this.repository.commit([this.repository.put(
                pk,
                'META',
                {
                    ...meta,
                    [field]: {
                        ...current,
                        failedReason: reasonCode(reason),
                    },
                    revision: meta.revision + 1,
                    updatedAt: this.ports.now(),
                } satisfies ConversationMeta,
                meta.revision,
            )])
        } catch (error) {
            // A concurrent change, such as a person choosing a lead, wins.
            // The next step reads the result.
            if (!isTransactionConditionalCheckFailure(error))
                throw error
        }
    }
}
