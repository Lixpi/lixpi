import { readFileSync } from 'node:fs'
import { connect } from '@nats-io/transport-node'
import { describe,expect,it } from 'vitest'
import { getNatsUserInboxPrefix,NATS_SUBJECTS,type ConversationActivityPage,type ConversationEvent,type ConversationReplay,type ConversationReportsPage,type ConversationSessionStatus } from '@lixpi/constants'

type HostedRun = {
    conversationAssetId:string
    sessionGeneration:number
    taskId:string
    helperId:string
    helperRunnerId:string
    helperProfileId:string
    resultMarker:string
}
type RecoveryRun = HostedRun & {
    replacementId:string
    replacementRunnerId:string
    replacementProfileId:string
    originalResource:string
    remainingResource:string
    faultReceiptFile:string
}
type Fixture = {
    disposableWorkspace:true
    server:string
    tokenFile:string
    userId:string
    workspaceId:string
    completion:HostedRun
    recovery:RecoveryRun
}
const source = process.env.LIXPI_LIVE_HOSTED_RUNNER_PROOF
const subjects = NATS_SUBJECTS.CONVERSATION_SUBJECTS

// Read-only acceptance verifier. Physical exit and an actual delayed reply are
// observed outside the broker by the operator of the disposable runner.
describe.skipIf(!source)('two hosted runner acceptance runs',()=>{
    it('verifies real report delivery and confirmed loss followed by recovery from retained progress',async()=>{
        const fixture = JSON.parse(readFileSync(source!,'utf8')) as Fixture
        expect(fixture.disposableWorkspace).toBe(true)
        expect(fixture.completion.conversationAssetId).not.toBe(fixture.recovery.conversationAssetId)
        const token = readFileSync(fixture.tokenFile,'utf8').trim()
        const nc = await connect({
            servers:[fixture.server],
            token,
            inboxPrefix:getNatsUserInboxPrefix(fixture.userId),
            reconnect:false,
            timeout:5000,
        })

        try {
            for (const run of [fixture.completion,fixture.recovery]) {
                expect(run.resultMarker.trim().length).toBeGreaterThan(7)
                const scope = {
                    protocolVersion:1,
                    workspaceId:fixture.workspaceId,
                    conversationAssetId:run.conversationAssetId,
                }
                const read = async <T>(subject:string,more:object={}) => {
                    const reply = (await nc.request(subject,JSON.stringify({
                        ...scope,
                        ...more,
                        token,
                    }),{timeout:7000})).json<T & { error?:unknown }>()

                    if (reply.error)
                        throw new Error('Hosted session evidence is unavailable.')

                    return reply
                }
                const status = await read<ConversationSessionStatus>(subjects.SESSION_STATUS)
                expect(status.sessionGeneration).toBe(run.sessionGeneration)
                expect(status.hasMoreEffects).not.toBe(true)
                const activity = await read<ConversationActivityPage>(subjects.SESSION_ACTIVITY)
                const reports = await read<ConversationReportsPage>(subjects.SESSION_REPORTS)
                expect(activity.cursor).toBeFalsy()
                expect(reports.cursor).toBeFalsy()
                const hostedParticipant = (id:string,runnerId:string,profileId:string) => {
                    expect(status.launchChoices?.some(choice=>choice.runnerId===runnerId && choice.profileId===profileId && choice.location==='lixpi-hosted')).toBe(true)
                    expect(activity.commands.some(row=>row.sessionGeneration===run.sessionGeneration && row.command.kind==='request-child' && row.command.childParticipantId===id && row.command.runnerId===runnerId && row.command.profileId===profileId)).toBe(true)
                }
                hostedParticipant(run.helperId,run.helperRunnerId,run.helperProfileId)
                const assignment = activity.commands.find(row=>row.sessionGeneration===run.sessionGeneration && row.command.kind==='delegate' && row.command.assigneeParticipantId===run.helperId && row.command.taskId===run.taskId)
                expect(assignment).toBeDefined()
                const events: ConversationEvent[] = []
                let afterEventSeq = 0

                for (;;) {
                    const page = await read<ConversationReplay>(subjects.REPLAY,{
                        afterEventSeq,
                        limit:100,
                    })
                    expect(page.snapshotRequired).not.toBe(true)
                    events.push(...page.events)

                    if (!page.hasMore)
                        break

                    expect(page.events.length).toBeGreaterThan(0)
                    afterEventSeq = page.events.at(-1)!.eventSeq
                }

                const report = reports.reports.filter(row=>row.taskId===run.taskId)
                expect(report).toHaveLength(1)
                expect(report[0].summary).toContain(run.resultMarker)
                expect(events.some(row=>row.type==='session.report.delivered' && row.payload.reportSeq===report[0].reportSeq && row.payload.taskId===run.taskId && row.payload.attemptId===report[0].attemptId)).toBe(true)

                if (!('replacementId' in run)) {
                    expect(report[0].reporterParticipantId).toBe(run.helperId)

                    continue
                }

                const recovery = fixture.recovery
                expect(recovery.originalResource).not.toBe(recovery.remainingResource)
                expect(recovery.replacementId).not.toBe(run.helperId)
                expect(recovery.replacementRunnerId).not.toBe(run.helperRunnerId)
                hostedParticipant(recovery.replacementId,recovery.replacementRunnerId,recovery.replacementProfileId)
                const changes = events.flatMap(event=>event.type==='session.attempt.changed'
                    && event.payload.taskId===run.taskId
                    ? [{
                        ...event.payload,
                        seq:event.eventSeq,
                    }]
                    : [])
                const lost = changes.find(row=>row.state==='unexpectedly-terminated' && row.participantId===run.helperId && row.terminationReason==='heartbeat-expired')
                const successor = changes.find(row=>row.state==='running' && row.recoveryOrigin==='heartbeat-recovery' && row.participantId===recovery.replacementId && row.predecessorAttemptId===lost?.attemptId)
                expect(lost?.terminationConfirmedAt).toBeDefined()
                expect(successor?.seq).toBeGreaterThan(lost!.seq)
                expect(activity.commands.some(row=>row.systemOrigin==='heartbeat-recovery' && row.command.kind==='retry' && row.command.taskId===run.taskId)).toBe(true)
                expect(report[0].attemptId).toBe(successor!.attemptId)
                expect(report[0].reporterParticipantId).toBe(recovery.replacementId)
                const effects = status.effects?.filter(row=>row.taskId===run.taskId && row.state==='applied') ?? []
                const original = effects.filter(row=>row.resources.includes(recovery.originalResource))
                expect(original).toHaveLength(1)
                expect(original[0].attemptId).toBe(lost!.attemptId)
                expect(effects.some(row=>row.attemptId===successor!.attemptId && row.resources.includes(recovery.remainingResource))).toBe(true)
                const fault = JSON.parse(readFileSync(recovery.faultReceiptFile,'utf8'))
                expect(fault).toMatchObject({
                    workspaceId:fixture.workspaceId,
                    conversationAssetId:run.conversationAssetId,
                    sessionGeneration:run.sessionGeneration,
                    taskId:run.taskId,
                    attemptId:lost!.attemptId,
                    runnerId:run.helperRunnerId,
                    participantId:run.helperId,
                })
                expect(fault.progressMarker).toBe(recovery.resultMarker)
                expect(fault.containerId).toMatch(/^[a-f0-9]{64}$/u)

                for(const key of ['disconnectAt','localLeaseExpiresAt','containerExitAt','reconnectAt','lateReplyAt'])
                    expect(Number.isSafeInteger(fault[key])).toBe(true)

                expect(original[0].updatedAt).toBeLessThanOrEqual(fault.disconnectAt)
                expect(fault.localLeaseExpiresAt).toBeGreaterThan(fault.disconnectAt)
                expect(fault.containerExitAt).toBeGreaterThanOrEqual(fault.localLeaseExpiresAt)
                expect(fault.reconnectAt).toBeGreaterThanOrEqual(fault.containerExitAt)
                expect(fault.lateReplyAt).toBeGreaterThanOrEqual(fault.reconnectAt)
                expect(fault.lateReplyAt).toBeGreaterThanOrEqual(lost!.terminationConfirmedAt!)
                expect(['CONVERSATION_ATTEMPT_OWNER_LOST','CONVERSATION_ATTEMPT_CLOSED','CONVERSATION_LATE_RESULT_UNAVAILABLE','CONVERSATION_DELIVERY_UNAVAILABLE']).toContain(fault.lateReplyCode)
            }
        } finally { await nc.close() }
    },90000)
})

