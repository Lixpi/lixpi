import { randomUUID } from 'node:crypto'
import { setTimeout } from 'node:timers/promises'
import { connect } from '@nats-io/transport-node'
import { expect, it } from 'vitest'
import {
    getNatsUserInboxPrefix,
    getNatsUserSubjectToken,
    NATS_SUBJECTS,
    type ConversationEvent,
    type ConversationReplay,
    type ConversationSessionAcknowledgement,
    type ConversationSessionStatus,
    type ConversationSnapshot,
} from '@lixpi/constants'
import {
    createShelbyLocalProofWorkspace,
    readShelbyLocalProofIdentity,
} from './live-agent-session-local-fixture.ts'

it.runIf(process.env.LIXPI_WORKSPACE_AGENT_MONITOR_RUNTIME_TEST === 'true')('delivers a real session event on the user workspace wildcard and denies a foreign user lane', async () => {
    const local = await readShelbyLocalProofIdentity()
    const broker = await connect({
        servers: [local.server],
        token: local.token,
        inboxPrefix: getNatsUserInboxPrefix(local.userId),
        reconnect: false,
    })
    const request = async <T>(subject: string, payload: object): Promise<T> => {
        const reply = (await broker.request(subject, JSON.stringify({
            ...payload,
            token: local.token,
        }), { timeout: 5000 })).json<T & { error?: unknown }>()

        if (reply.error)
            throw new Error(`The request to ${subject} was rejected.`)

        return reply
    }
    const subjects = NATS_SUBJECTS.CONVERSATION_SUBJECTS
    const workspaces = NATS_SUBJECTS.WORKSPACE_SUBJECTS
    let workspaceId: string | undefined
    let scope: Pick<ConversationSnapshot, 'protocolVersion' | 'workspaceId' | 'conversationAssetId'> | undefined

    try {
        workspaceId = (await createShelbyLocalProofWorkspace(request)).workspaceId
        const eventSeen = Promise.withResolvers<ConversationEvent>()
        const commandId = randomUUID()
        broker.subscribe(`${subjects.STATUS}.${getNatsUserSubjectToken(local.userId)}.${workspaceId}.*`, { callback: (error, message) => {
            if (error) {
                eventSeen.reject(error)

                return
            }

            const event = message.json<ConversationEvent>()

            if (
                event.type === 'session.command.accepted'
                && event.payload.commandId === commandId
            )
                eventSeen.resolve(event)
        } })
        await broker.flush()
        const opened = await request<ConversationSnapshot>(subjects.CREATE, {
            protocolVersion: 1,
            workspaceId,
            clientConversationId: randomUUID(),
        })
        scope = {
            protocolVersion: 1,
            workspaceId,
            conversationAssetId: opened.conversationAssetId,
        }
        const status = await request<ConversationSessionStatus>(subjects.SESSION_STATUS, scope)
        expect(status.lifecycle).toBe('active')
        const acknowledgement = await request<ConversationSessionAcknowledgement>(subjects.SESSION_COMMAND, {
            ...scope,
            commandId,
            sessionGeneration: status.sessionGeneration,
            command: { kind: 'terminate' },
        })
        expect(acknowledgement.status).toBe('accepted')
        const observed = await Promise.race([eventSeen.promise, setTimeout(4500, undefined, { ref: false })])
        expect(observed).toMatchObject({
            ...scope,
            type: 'session.command.accepted',
            payload: {
                commandId,
                kind: 'terminate',
            },
        })
        const backfill = await request<ConversationReplay>(subjects.REPLAY, {
            ...scope,
            afterEventSeq: 0,
        })
        expect(backfill.events).toContainEqual(observed)
        const permissionDenied = Promise.withResolvers<Error>()
        broker.subscribe(`${subjects.STATUS}.${getNatsUserSubjectToken(`foreign-${randomUUID()}`)}.${workspaceId}.*`, { callback: error => {
            if (error)
                permissionDenied.resolve(error)
        } })
        await broker.flush()
        expect((await Promise.race([permissionDenied.promise, setTimeout(4500, undefined, { ref: false })]))?.message).toMatch(/permission/i)
    } finally {
        try {
            if (scope) {
                const current = await request<ConversationSessionStatus>(subjects.SESSION_STATUS, scope)
                const acknowledgement = await request<ConversationSessionAcknowledgement>(subjects.SESSION_COMMAND, {
                    ...scope,
                    commandId: randomUUID(),
                    sessionGeneration: current.sessionGeneration,
                    command: { kind: 'clear' },
                })
                expect(acknowledgement.status).toBe('accepted')
                await expect.poll(async () => (await request<ConversationSessionStatus>(subjects.SESSION_STATUS, scope!)).lifecycle).toBe('cleared')
            }

            if (workspaceId)
                expect(await request(workspaces.DELETE_WORKSPACE, { workspaceId })).toMatchObject({ deletedWorkspaceIds: [workspaceId] })
        } finally {
            await broker.close()
        }
    }
}, 25_000)
