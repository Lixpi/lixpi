import {
    type AgentModelConfigurationProfile,
    type ConversationTask,
    type WorkspaceAgentLead,
    type WorkspaceAgentLeadOption,
} from '@lixpi/constants'
import {
    getConfiguredModelProfile,
    listModelProfiles,
} from '../../services/account-model-profiles.ts'
import { readConnectedLeadChoices } from '../../services/account-orchestration-options.ts'
import {
    type AgentRunnerLifecycle,
} from '../../services/agent-runner-lifecycle.ts'
import Workspace from '../../models/workspace.ts'
import { canEditWorkspace } from '../../services/workspace-navigation/access.ts'
import { workspaceTreeRepository } from '../../services/workspace-tree.ts'
import {
    type ConversationAdapters,
} from './conversation-adapters.ts'
import { ConversationDispatcher } from './conversation-dispatcher.ts'
import {
    conversationPartition,
    conversationSessionKeys,
    conversationSessionState,
    type ConversationMeta,
    type ConversationRepository,
    type WorkspaceAgentLeadTemplate,
} from './conversation-repository.ts'
import {
    readWorkspaceAgentConfiguration,
    workspaceNativeRestartKey,
    workspaceNativeRestartIssuedKey,
    workspaceAgentInterruptFence,
    WorkspaceAgentConfiguration,
    type WorkspaceNativeRestartIssued,
    type WorkspaceNativeRestartEvidence,
    type WorkspaceAgentConfigurationAccess,
    type WorkspaceAgentConfigurationRecord,
} from './workspace-agent-configuration.ts'
import { WorkspaceAgentConfigurationActivity } from './workspace-agent-configuration-activity.ts'
import { ConversationParticipantExecutionLedger } from './conversation-participant-execution.ts'

const leadLabels = {
    lixpi: 'Lixpi',
    codex: 'Codex',
    'claude-code': 'Claude Code',
    custom: 'Custom',
}

export const workspaceAgentModelOwner = async (workspaceId: string): Promise<string> => {
    const owners = (await workspaceTreeRepository().listWorkspaceGrants(workspaceId)).filter(grant => grant.accessLevel === 'owner')

    if (owners.length !== 1)
        throw new Error('WORKSPACE_AGENT_CONFIGURATION_OWNER_UNAVAILABLE')

    return owners[0]!.userId
}

export const resolveWorkspaceAgentModelProfile = async (
    repository: ConversationRepository,
    meta: ConversationMeta,
): Promise<AgentModelConfigurationProfile | undefined> => {
    const record = await readWorkspaceAgentConfiguration(repository, meta)
    const policy = record?.applied.settings.modelRouting

    if (
        policy?.kind === 'saved-profile'
        && record?.modelProfileOwner
    ) {
        const profile = await getConfiguredModelProfile(record.modelProfileOwner, policy.profileId)

        if (profile?.id === policy.profileId)
            return profile
    }

    return await getConfiguredModelProfile(await workspaceAgentModelOwner(meta.workspaceId))
}

export const resolveWorkspaceAgentLeadTemplate = async (
    scope: Pick<ConversationMeta, 'organizationId' | 'workspaceId' | 'conversationAssetId'> & { sessionGeneration: number },
    userId: string,
    record: WorkspaceAgentConfigurationRecord,
): Promise<WorkspaceAgentLeadTemplate | undefined> => {
    const { lead } = record.applied.settings

    if (
        lead.harnessId !== 'codex'
        && lead.harnessId !== 'claude-code'
    )
        return undefined

    const choices = await readConnectedLeadChoices(
        scope,
        userId,
        lead.harnessId,
    )
    const selected = userId === record.leadProfileOwner
        && lead.runnerId
        && lead.profileId
        ? choices.find(choice => choice.runnerId === lead.runnerId && choice.profileId === lead.profileId)
        : choices.length === 1
            ? choices[0]
            : undefined

    return (
        selected && {
            harness: lead.harnessId,
            displayName: leadLabels[lead.harnessId],
            runnerId: selected.runnerId,
            profileId: selected.profileId,
            expectedAuthMode: selected.authMode,
        }
    )
}

const optionFor = (
    lead: WorkspaceAgentLead,
    available: boolean,
    unavailableReason?: string,
): WorkspaceAgentLeadOption => ({
    lead,
    label: leadLabels[lead.harnessId],
    available,
    ...(unavailableReason && { unavailableReason }),
})

const readLeads = async (access: WorkspaceAgentConfigurationAccess): Promise<WorkspaceAgentLeadOption[]> => {
    const scope = {
        organizationId: access.organizationId,
        workspaceId: access.workspaceId,
        conversationAssetId: access.workspaceId,
        sessionGeneration: 1,
    }
    const options = await Promise.all(
        (['codex', 'claude-code'] as const).map(async harnessId => {
            const choices = await readConnectedLeadChoices(
                scope,
                access.userId,
                harnessId,
            )

            if (!choices.length)
                return [optionFor(
                    { harnessId },
                    false,
                    'No signed-in launch profile is available.',
                )]

            return choices.map(
                ({
                    profileId,
                    runnerId,
                }) => optionFor(
                    {
                        harnessId,
                        profileId,
                        runnerId,
                    },
                    true,
                ),
            )
        }),
    )

    return [optionFor({ harnessId: 'lixpi' }, true), ...options.flat()]
}

export const createWorkspaceAgentConfiguration = (
    repository: ConversationRepository,
    adapters: ConversationAdapters,
    lifecycle: AgentRunnerLifecycle,
): WorkspaceAgentConfiguration => {
    const activity = new WorkspaceAgentConfigurationActivity(repository)
    const ledger = new ConversationParticipantExecutionLedger(
        repository,
        {
            authorize: adapters.authorize,
            publish: adapters.publish,
            dispatchScheduled: dueAt => ConversationDispatcher.scheduled(dueAt),
            now: Date.now,
        },
    )

    return new WorkspaceAgentConfiguration(
        repository,
        {
            authorize: async (
                workspaceId,
                userId,
                write,
            ) => {
                const [access, workspace] = await Promise.all([
                    adapters.authorize(
                        workspaceId,
                        userId,
                        write,
                    ),
                    Workspace.getWorkspace({
                        workspaceId,
                        userId,
                    }),
                ])

                if (
                    'error' in workspace
                    || workspace.deletingAt
                    || workspace.organizationId !== access.organizationId
                )
                    throw new Error('WORKSPACE_AGENT_CONFIGURATION_ACCESS_DENIED')

                return {
                    ...access,
                    canEdit: canEditWorkspace(workspace.accessLevel),
                    createdAt: workspace.createdAt,
                    ownerUserId: await workspaceAgentModelOwner(workspaceId),
                }
            },
            profile: getConfiguredModelProfile,
            profiles: async userId => {
                const profiles: Awaited<ReturnType<typeof listModelProfiles>>['profiles'] = []
                let cursor: string | undefined

                do {
                    const page = await listModelProfiles(userId, { cursor })
    
                    profiles.push(...page.profiles)
                    cursor = page.cursor
                } while (cursor)

                return profiles.map(
                    ({ profile }) => ({
                        id: profile.id,
                        name: profile.name,
                    }),
                )
            },
            leads: readLeads,
            scan: access => activity.scan(access),
            nativeStatus: access => activity.nativeStatus(access),
            schedule: dueAt => ConversationDispatcher.scheduled(dueAt),
            interrupt: async (
                access,
                change,
                obstacles,
            ) => {
                const service = adapters.service()
                const epoch = change.applicationEpoch
                const consent = change.interruptConsent

                if (
                    epoch === undefined
                    || consent === undefined
                )
                    return

                const controlFence = workspaceAgentInterruptFence(
                    repository,
                    access,
                    {
                        changeId: change.changeId,
                        epoch,
                        consent,
                        userId: access.userId,
                    },
                )

                for await (const meta of activity.conversations(access)) {
                    if (meta.ownerUserId !== access.userId)
                        continue

                    for await (const {
                        binding,
                        attemptIds,
                    } of activity.interruptTargets(
                        meta,
                        access.userId,
                        obstacles,
                    )) {
                        const harness = binding.harness

                        if (
                            harness !== 'codex'
                            && harness !== 'claude-code'
                        )
                            continue

                        const scope = {
                            organizationId: access.organizationId,
                            conversationAssetId: meta.conversationAssetId,
                            userId: access.userId,
                            account: access.account,
                        }
                        const control = {
                            changeId: change.changeId,
                            epoch,
                            consent,
                            attemptIds,
                        }

                        if (!await ledger.protectWorkspaceRestart(
                            scope,
                            binding,
                            control,
                        ))
                            continue

                        const restart = await lifecycle.restartNative(
                            binding,
                            harness,
                            epoch,
                            change.settings.nativeSubagents[harness],
                            true,
                        )

                        if (restart.quiesced)
                            await ledger.confirmWorkspaceRestart(
                                scope,
                                binding,
                                control,
                            )
                    }
                }

                for (const obstacle of obstacles) {
                    if (!obstacle.conversationId)
                        continue

                    const pk = conversationPartition(access.organizationId, obstacle.conversationId)
                    const meta = await repository.read<ConversationMeta>(pk, 'META')

                    if (
                        meta?.ownerUserId !== access.userId
                        || meta.workspaceId !== access.workspaceId
                    )
                        continue

                    const reference = obstacle.id.split('/').at(-1)
                    const address = {
                        protocolVersion: 1 as const,
                        workspaceId: access.workspaceId,
                        conversationAssetId: meta.conversationAssetId,
                    }

                    if (
                        obstacle.kind === 'run'
                        && meta.run?.runId === reference
                        && meta.run?.state !== 'stopping'
                    )
                        await service.stop(
                            {
                                ...address,
                                runId: meta.run.runId,
                                clientCommandId: `workspace-${change.changeId}-${meta.run.runId}`,
                            },
                            access.userId,
                            {
                                pauseQueue: false,
                                workspaceFence: controlFence,
                            },
                        )

                    if (
                        obstacle.kind === 'queue'
                        && reference
                    )
                        await service.queue(
                            {
                                ...address,
                                expectedRevision: meta.queueRevision,
                                clientCommandId: `workspace-${change.changeId}-${reference}`,
                                action: 'cancel-message',
                                turnIds: [reference],
                            },
                            access.userId,
                            controlFence,
                        )

                    if (
                        obstacle.kind === 'intent'
                        && reference
                    )
                        await ledger.cancelWorkspaceQueuedWork(
                            {
                                organizationId: access.organizationId,
                                conversationAssetId: meta.conversationAssetId,
                                userId: access.userId,
                                account: access.account,
                            },
                            {
                                changeId: change.changeId,
                                epoch,
                                consent,
                                intentSeq: Number(reference),
                            },
                        )

                    if (
                        obstacle.kind === 'task'
                        && reference
                    ) {
                        const task = await repository.read<ConversationTask>(
                            pk,
                            conversationSessionKeys.task(reference),
                        )

                        if (
                            task
                            && ['accepted', 'awaiting-review'].includes(task.state)
                        )
                            await ledger.cancelWorkspaceQueuedWork(
                                {
                                    organizationId: access.organizationId,
                                    conversationAssetId: meta.conversationAssetId,
                                    userId: access.userId,
                                    account: access.account,
                                },
                                {
                                    changeId: change.changeId,
                                    epoch,
                                    consent,
                                    taskId: task.taskId,
                                },
                            )
                        else if (
                            task?.state === 'running'
                            && task.currentAttemptId
                        )
                            await service.sessions.workspaceInterrupt(
                                {
                                    ...address,
                                    sessionGeneration: conversationSessionState(meta).sessionGeneration,
                                    commandId: `workspace-${change.changeId}-${task.currentAttemptId}`,
                                    command: {
                                        kind: 'interrupt',
                                        taskId: task.taskId,
                                        participantId: task.assigneeParticipantId,
                                    },
                                },
                                access.userId,
                                controlFence,
                            )
                    }
                }
            },
            apply: async (
                access,
                previous,
                change,
            ) => {
                for await (const meta of activity.conversations(access)) {
                    for await (const binding of activity.bindings(meta)) {
                        const harness = binding.harness

                        if (
                            harness !== 'codex'
                            && harness !== 'claude-code'
                        )
                            continue

                        const desired = change.settings.nativeSubagents[harness]
                        const epoch = change.applicationEpoch!

                        const pk = conversationPartition(binding.organizationId, binding.conversationAssetId)
                        const issued = await repository.read<WorkspaceNativeRestartIssued>(
                            pk,
                            workspaceNativeRestartIssuedKey(binding.sessionGeneration, binding.participantId),
                        )
                        const forced = issued?.restartEpoch === epoch
                            && issued.instanceId === binding.instanceId
                            && issued.runnerId === binding.runnerId
                            && issued.nativeResumeHandle === binding.nativeResumeHandle
                        const stopped = forced ? await repository.read<WorkspaceNativeRestartEvidence>(
                            pk,
                            workspaceNativeRestartKey(binding.sessionGeneration, binding.participantId),
                        ) : undefined

                        if (
                            binding.nativeRestartEpoch === epoch
                            && (!forced || stopped?.restartEpoch === epoch)
                        )
                            continue

                        if (
                            forced
                            || previous.applied.settings.nativeSubagents[harness] !== desired
                        ) {
                            const restarted = await lifecycle.restartNative(
                                binding,
                                harness,
                                epoch,
                                desired,
                                forced,
                            )

                            if (
                                forced
                                && stopped?.restartEpoch !== epoch
                            ) {
                                const confirmed = restarted.quiesced && await ledger.confirmWorkspaceRestart(
                                    {
                                        organizationId: access.organizationId,
                                        conversationAssetId: binding.conversationAssetId,
                                        userId: access.userId,
                                        account: access.account,
                                    },
                                    binding,
                                    {
                                        changeId: change.changeId,
                                        epoch,
                                        attemptIds: issued.attemptIds,
                                    },
                                )

                                if (!confirmed)
                                    return false
                            }

                            if (!restarted.ready)
                                return false
                        }
                    }
                }

                return true
            },
        },
    )
}

let configuration: WorkspaceAgentConfiguration | undefined

export const configureWorkspaceAgentConfiguration = (service: WorkspaceAgentConfiguration): void => void (configuration = service)

export const workspaceAgentConfiguration = (): WorkspaceAgentConfiguration => {
    if (!configuration)
        throw new Error('WORKSPACE_AGENT_CONFIGURATION_UNAVAILABLE')

    return configuration
}
