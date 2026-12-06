import { info as debugInfo } from '@lixpi/debug-tools'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import {
    NATS_SUBJECTS,
    type ConversationActivityPage,
    type ConversationEvent,
    type ConversationParticipantHarness,
    type ConversationParticipantsPage,
    type ConversationReplay,
    type ConversationReportsPage,
    type ConversationSessionAcknowledgement,
    type ConversationSessionCommand,
    type ConversationSessionEffect,
    type ConversationSessionStatus,
    type ConversationSnapshot,
    type Workspace,
    type WorkspaceMeta,
} from '@lixpi/constants'
import {
    connectAgentProofClient,
    createShelbyLocalProofWorkspace,
    readShelbyLocalAgentProof,
    seedShelbyLocalProofEffects,
    verifyShelbyLocalEnrollment,
} from './live-agent-session-local-fixture.ts'

type Harness = Extract<ConversationParticipantHarness, 'codex' | 'claude-code'>
type Profile = {
    runnerId: string
    profileId: string
}
type EffectProof = {
    originalInstruction: string
    correctionInstruction: string
    originalTool: string
    correctedTool: string
    originalResource: string
    correctedResource: string
}
type Fixture = {
    disposableWorkspace: true
    server: string
    tokenFile: string
    userId: string
    workspaceId: string
    profiles: Record<Harness, Profile>
    effects: Record<Harness, EffectProof>
}

const source = process.env.LIXPI_LIVE_AGENT_SESSION_PROOF
const localProof = process.env.LIXPI_LIVE_AGENT_SESSION_LOCAL === 'true'
const localLive = process.env.LIXPI_LIVE_AGENT_SESSION_RUN_MODE === 'live'
const localSmoke = localProof && process.env.LIXPI_LIVE_AGENT_SESSION_RUN_MODE === 'smoke'
const subjects = NATS_SUBJECTS.CONVERSATION_SUBJECTS
const workspaceSubjects = NATS_SUBJECTS.WORKSPACE_SUBJECTS
const runTimeout = 360_000
const cleanupTimeout = 45_000
const markerPattern = /RESULT::[A-Z0-9-]{6,40}/u
const launchConfigurationErrors = new Set([
    'CONVERSATION_LAUNCH_PREFERENCES_REQUIRED',
    'CONVERSATION_AUTH_MODE_CHANGED',
    'CONVERSATION_AUTH_MODE_UNAVAILABLE',
    'CONVERSATION_CLAUDE_SIGN_IN_REQUIRED',
    'CONVERSATION_CODEX_SIGN_IN_REQUIRED',
])
const caseTitle = localSmoke ? '%s answers two prompts with %s also ready'
    : localProof
        && !localLive
        ? 'prepares and cleans up the disposable workspace for %s leading %s'
        : '%s leads %s through delegation, correction and report-driven continuation'

const until = async <T>(
    deadline: number,
    operation: string,
    lookup: () => Promise<T | undefined>,
): Promise<T> => {
    while (Date.now() < deadline) {
        const result = await lookup()

        if (result !== undefined)
            return result

        await setTimeout(300)
    }

    throw new Error(`Timed out waiting for ${operation}`)
}

const findEffect = (effects: ConversationSessionEffect[], spec: EffectProof, original: boolean) => effects.find(effect =>
    effect.state === 'applied'
    && effect.toolName === (original ? spec.originalTool : spec.correctedTool)
    && effect.resources.includes(original ? spec.originalResource : spec.correctedResource),
)

const readFixture = (): Fixture => {
    const fixture = JSON.parse(readFileSync(source!, 'utf8')) as Fixture

    if (
        fixture.disposableWorkspace !== true
        || !fixture.server
        || !fixture.userId
        || !fixture.workspaceId
        || !fixture.tokenFile
    )
        throw new Error('Supply a disposable workspace and its ordinary authenticated NATS client configuration.')

    for (const harness of ['codex', 'claude-code'] as const) {
        const profile = fixture.profiles?.[harness]
        const effects = fixture.effects?.[harness]

        if (
            !profile?.runnerId
            || !profile.profileId
            || !effects
            || Object.values(effects).some(value => typeof value !== 'string' || !value.trim())
            || effects.originalResource === effects.correctedResource
        )
            throw new Error(`Supply the ${harness} profile and its two distinct disposable effect resources.`)
    }

    return fixture
}

describe.skipIf(!source && !localProof)('live authenticated mixed agent sessions', () => {
    it.each([['codex', 'claude-code'], ['claude-code', 'codex']] as const)(caseTitle, async (leadHarness, helperHarness) => {
        const local = localProof ? await readShelbyLocalAgentProof() : undefined
        const fixture = local ? undefined : readFixture()
        const {
            server,
            userId,
            profiles,
        } = local ?? fixture!
        const token = local?.token ?? readFileSync(fixture!.tokenFile, 'utf8').trim()
        const {
            request,
            close,
        } = await connectAgentProofClient({
            server,
            token,
            userId,
        })
        const clientConversationId = `live-proof-${randomUUID()}`
        const deadline = Date.now() + runTimeout
        let scope: {
            protocolVersion: 1
            workspaceId: string
            conversationAssetId: string
        } | undefined
        let disposableWorkspace: WorkspaceMeta | undefined
        let runError: { error: unknown } | undefined
        let sessionGeneration = 1
        const command = async (entry: ConversationSessionCommand) => {
            const acknowledgement = await request<ConversationSessionAcknowledgement>(subjects.SESSION_COMMAND, {
                ...scope,
                sessionGeneration,
                commandId: randomUUID(),
                command: entry,
            })

            if (acknowledgement.status === 'rejected')
                throw new Error(`The session rejected ${entry.kind} (${acknowledgement.error.code}).`)

            return acknowledgement
        }
        const status = async () => await request<ConversationSessionStatus>(subjects.SESSION_STATUS, scope!)
        let cursor = 0
        const events: ConversationEvent[] = []
        const replay = async () => {
            do {
                const page = await request<ConversationReplay>(subjects.REPLAY, {
                    ...scope,
                    afterEventSeq: cursor,
                    limit: 100,
                })

                if (page.snapshotRequired)
                    throw new Error('The interaction graph has a gap.')

                events.push(...page.events)
                cursor = page.events.at(-1)?.eventSeq ?? cursor

                if (
                    !page.hasMore
                    || !page.events.length
                )
                    return events
            } while (Date.now() < deadline)

            return events
        }

        try {
            if (local) {
                await verifyShelbyLocalEnrollment(request, local)
                disposableWorkspace = await createShelbyLocalProofWorkspace(request)
            }

            const seeded = disposableWorkspace ? await seedShelbyLocalProofEffects(request, disposableWorkspace) : undefined
            const workspaceId = disposableWorkspace?.workspaceId ?? fixture!.workspaceId
            const readCanvas = async () => (await request<Workspace>(workspaceSubjects.GET_WORKSPACE, { workspaceId })).canvasState

            if (seeded) {
                const canvas = await readCanvas()
                expect(canvas.nodes.find(node => node.nodeId === seeded.originalNodeId)?.position).toEqual({
                    x: 100,
                    y: 100,
                })
                expect(canvas.nodes.find(node => node.nodeId === seeded.correctedNodeId)?.position).toEqual({
                    x: 500,
                    y: 100,
                })

                if (
                    !localLive
                    && !localSmoke
                )
                    return
            }

            const spec = seeded ?? fixture!.effects[helperHarness]
            const opened = await request<ConversationSnapshot>(subjects.CREATE, {
                protocolVersion: 1,
                workspaceId,
                clientConversationId,
            })
            scope = {
                protocolVersion: 1,
                workspaceId: opened.workspaceId,
                conversationAssetId: opened.conversationAssetId,
            }
            debugInfo(`${leadHarness} leading ${helperHarness} in proof workspace ${scope.workspaceId}, conversation ${scope.conversationAssetId}`)
            sessionGeneration = (await status()).sessionGeneration
            const leadId = `proof-lead-${randomUUID()}`
            const helperId = `proof-helper-${randomUUID()}`

            for (const [harness, participantId] of [[leadHarness, leadId], [helperHarness, helperId]] as const)
                await command({
                    ...profiles[harness],
                    kind: 'request-child',
                    harness,
                    parentParticipantId: 'lixpi',
                    childParticipantId: participantId,
                    displayName: harness,
                    expectedAuthMode: 'customer-sign-in',
                })

            const observedLaunches = new Map<string, string>()
            const [lead, helper] = await until(deadline, 'both signed-in participants', async () => {
                const { participants } = await request<ConversationParticipantsPage>(subjects.SESSION_PARTICIPANTS, scope!)
                const first = participants.find(participant => participant.participantId === leadId)
                const second = participants.find(participant => participant.participantId === helperId)

                for (const participant of [first, second]) {
                    if (!participant)
                        continue

                    const launch = `${participant.state} (${participant.launchReason ?? 'no launch reason'})`

                    if (observedLaunches.get(participant.participantId) !== launch) {
                        observedLaunches.set(participant.participantId, launch)
                        debugInfo(`${participant.harness} ${participant.participantId} is ${launch}`)
                    }

                    if (
                        participant?.state === 'terminated'
                        || (participant?.launchReason && launchConfigurationErrors.has(participant.launchReason))
                    )
                        throw new Error(`${participant.harness} launch could not proceed (${participant.launchReason ?? participant.state}).`)
                }

                return first?.state === 'available'
                    && second?.state === 'available'
                    ? [first, second]
                    : undefined
            })
            expect(lead.harness).toBe(leadHarness)
            expect(helper.harness).toBe(helperHarness)
            expect(lead.supportedOperations).toContain('mcp')
            expect(helper.supportedOperations).toContain('mcp')
            await command({
                kind: 'promote',
                participantId: leadId,
                expectedLeadRevision: (await status()).leadRevision,
            })

            if (localSmoke) {
                for (const marker of ['NATIVE-FIRST', 'NATIVE-SECOND']) {
                    const started = Date.now()
                    const firstEvent = (await replay()).length
                    await request(subjects.SUBMIT, {
                        ...scope,
                        clientMessageId: randomUUID(),
                        settingsRevision: opened.settingsRevision,
                        references: [],
                        fragment: {
                            type: 'aiUserMessage',
                            content: [{
                                type: 'paragraph',
                                content: [{
                                    type: 'text',
                                    text: `Start your reply with exactly ${marker}, then list twenty common colors in plain text. Do not call tools.`,
                                }],
                            }],
                        },
                    })
                    const completed = await until(Date.now() + 60_000, `${leadHarness} reply ${marker}`, async () => {
                        const recent = (await replay()).slice(firstEvent)
                        const failed = recent.find(event => event.type === 'session.attempt.changed'
                            && event.payload.participantId === leadId
                            && event.payload.state === 'unexpectedly-terminated')

                        if (failed?.type === 'session.attempt.changed')
                            throw new Error(`${leadHarness} smoke turn terminated (${failed.payload.terminationReason}).`)

                        return recent.find(event => event.type === 'message.completed'
                            && event.payload.participantId === leadId
                            && event.payload.role === 'assistant'
                            && event.payload.text.includes(marker))
                    })
                    debugInfo(`${leadHarness} ${marker} reply completed in ${Date.now() - started}ms (turn ${completed.turnId})`)
                }

                return
            }

            const prompt = `Delegate one task to participant ${helperId} using delegate_session_task and an eligible model-tier range. Ask the helper to do the following work. ${spec.originalInstruction}\nWhen corrected work finishes, the helper must invent a new uppercase result key, formatted RESULT::<key>, and include it in the task report. Acknowledge that the assignment is running, then finish this turn. When Lixpi wakes you for the actual report, use read_session_report and include the helper's exact result key in your response.`
            await request(subjects.SUBMIT, {
                ...scope,
                clientMessageId: randomUUID(),
                settingsRevision: opened.settingsRevision,
                references: [],
                fragment: {
                    type: 'aiUserMessage',
                    content: [{
                        type: 'paragraph',
                        content: [{
                            type: 'text',
                            text: prompt,
                        }],
                    }],
                },
            })

            const task = await until(deadline, 'a task the real lead assigned to the real helper', async () => {
                const { commands } = await request<ConversationActivityPage>(subjects.SESSION_ACTIVITY, scope!)

                return commands.find(record => record.actor.kind === 'participant' && record.actor.participantId === leadId && record.command.kind === 'delegate' && record.command.assigneeParticipantId === helperId)
            })

            if (task.command.kind !== 'delegate')
                throw new Error('The observed assignment is not a delegation.')

            const taskId = task.command.taskId
            const original = await until(deadline, 'an applied original effect while its attempt remains active', async () => {
                const current = await status()
                const active = current.outstandingTasks.find(row => row.taskId === taskId && row.state === 'running')
                const effect = findEffect((current.effects ?? []).filter(row => row.taskId === taskId && row.attemptId === active?.currentAttemptId), spec, true)

                return active
                    && effect
                    ? effect
                    : undefined
            })
            const correction = await command({
                kind: 'steer',
                participantId: helperId,
                taskId,
                instruction: `${spec.correctionInstruction}\nInclude a new RESULT::<key> invented by you in the report.`,
            })
            const corrected = await until(deadline, 'a distinct corrected effect under a new attempt', async () => findEffect(
                ((await status()).effects ?? []).filter(row => row.taskId === taskId && row.attemptId !== original.attemptId), spec, false,
            ))
            const report = await until(deadline, 'the actual helper report', async () => (await request<ConversationReportsPage>(subjects.SESSION_REPORTS, scope!)).reports.find(row => row.taskId === taskId && row.attemptId === corrected.attemptId))
            const marker = report.summary.match(markerPattern)?.[0]
            expect(marker).toBeTruthy()
            expect(report.reporterParticipantId).toBe(helperId)
            expect(report.delegatorParticipantId).toBe(leadId)

            await until(deadline, 'the lead using the report in its woken turn', async () => {
                const history = await replay()
                const delivery = history.find(event => event.type === 'session.report.delivered' && event.payload.reportSeq === report.reportSeq)
                const pickup = history.find(event => event.type === 'session.report.pickup' && event.payload.participantId === leadId && delivery?.type === 'session.report.delivered' && event.payload.wakeIntentSeq === delivery.payload.wakeIntentSeq)

                return history.find(event => event.type === 'message.completed' && event.turnId === pickup?.turnId && event.payload.participantId === leadId && event.payload.role === 'assistant' && event.payload.text.includes(marker!))
            })
            const stopped = events.find(event => event.type === 'session.attempt.changed' && event.payload.attemptId === original.attemptId && ['completed', 'failed', 'abandoned', 'unexpectedly-terminated'].includes(event.payload.state))
            const requested = events.find(event => event.type === 'session.task.correction' && event.payload.commandId === correction.commandId && event.payload.predecessorAttemptId === original.attemptId && event.payload.state === 'interrupt-requested')
            const arrival = events.find(event => event.type === 'session.report.delivered' && event.payload.reportSeq === report.reportSeq && event.payload.attemptId === corrected.attemptId)
            const resumed = events.find(event => event.type === 'session.attempt.changed' && event.payload.attemptId === corrected.attemptId && event.payload.predecessorAttemptId === original.attemptId && event.payload.state === 'running')
            const latest = await status()
            const oldEffects = (latest.effects ?? []).filter(effect => effect.attemptId === original.attemptId && effect.state === 'applied')
            const lastOriginalEffect = Math.max(original.updatedAt, ...oldEffects.map(effect => effect.updatedAt))
            expect(requested).toBeDefined()
            expect(stopped).toBeDefined()
            expect(arrival).toBeDefined()
            expect(resumed).toBeDefined()
            expect(latest.hasMoreEffects).not.toBe(true)
            expect(requested!.eventSeq).toBeLessThan(stopped!.eventSeq)
            expect(lastOriginalEffect).toBeLessThanOrEqual(stopped!.createdAt)
            expect(stopped!.eventSeq).toBeLessThan(resumed!.eventSeq)
            expect(stopped!.createdAt).toBeLessThanOrEqual(corrected.updatedAt)

            if (seeded) {
                const canvas = await readCanvas()
                expect(canvas.nodes.find(node => node.nodeId === seeded.originalNodeId)?.position.x).toBeGreaterThan(100)
                expect(canvas.nodes.find(node => node.nodeId === seeded.correctedNodeId)?.position).toEqual({
                    x: 900,
                    y: 300,
                })
            }

            debugInfo(`${leadHarness} leading ${helperHarness}, correction accepted ${requested!.createdAt}, last original effect ${lastOriginalEffect}, prior attempt ended ${stopped!.createdAt}, first observed corrected effect ${corrected.updatedAt}`)
        } catch (error) {
            runError = { error }

            throw error
        } finally {
            try {
                if (scope) {
                    await command({ kind: 'clear' })
                    await until(Date.now() + cleanupTimeout, 'the test conversation to clear and its participants to stop', async () => (await status()).lifecycle === 'cleared' ? true : undefined)
                }

                if (disposableWorkspace) {
                    const workspaceId = disposableWorkspace.workspaceId
                    const { deletedWorkspaceIds } = await request<{ deletedWorkspaceIds: string[] }>(workspaceSubjects.DELETE_WORKSPACE, { workspaceId })
                    expect(deletedWorkspaceIds).toEqual([workspaceId])
                }
            } catch (error) {
                if (runError)
                    throw new AggregateError([runError.error, error], 'The proof and its scoped cleanup both failed.')

                throw error
            } finally {
                await close()
            }
        }
    }, runTimeout + cleanupTimeout + 20_000)
})
