import { randomBytes } from 'node:crypto'
import {
    codexAccountKey,
    codexCustomerId,
    codexUserCode,
    codexVerificationUrl,
    type CodexAccountActor,
    type CodexAccountControl,
    type CodexAccountReply,
    type CodexAccountFailure,
    type CodexAccountStatus,
    type CodexDeviceSession,
    type CodexLoginStatus,
} from '@lixpi/constants'
import {
    type AgentRunnerDirectory,
} from './agent-runner-directory.ts'

export type { CodexAccountActor } from '@lixpi/constants'
export class CodexAccountError extends Error {
    constructor(readonly code: CodexAccountFailure) {
        super(code)
    }
}

export type CodexAccountPort = {
    start: (actor: CodexAccountActor) => Promise<CodexDeviceSession>
    status: (
        actor: CodexAccountActor,
        requestId: string,
    ) => Promise<CodexLoginStatus>
    cancel: (
        actor: CodexAccountActor,
        requestId: string,
    ) => Promise<void>
    account: (actor: CodexAccountActor) => Promise<CodexAccountStatus>
}

export const createCodexAccountPort = (config: {
    runnerId?: string
    directory: Pick<AgentRunnerDirectory, 'enrollment'>
    requester: { request: (
        subject: string,
        input: CodexAccountControl,
        timeout: number,
    ) => Promise<unknown> }
}): CodexAccountPort => {
    const request = async (
        actor: CodexAccountActor,
        action: CodexAccountControl['action'],
        requestId: string,
    ) => {
        const runnerId = config.runnerId
        const enrollment = runnerId && config.directory.enrollment(runnerId)

        if (
            !enrollment
            || enrollment.location !== 'customer'
            || enrollment.customerId !== actor.customerId
            || !enrollment.capabilities?.includes('codex-customer-sign-in')
        )
            throw new CodexAccountError('unavailable')

        if (
            !codexAccountKey(requestId)
            || !codexAccountKey(actor.profileScope)
            || !codexCustomerId(actor.customerId)
        )
            throw new CodexAccountError('invalid')

        let reply: CodexAccountReply

        try {
            reply = (await config.requester.request(
                `conversation.runner.${Buffer.from(enrollment.runnerId).toString('hex')}.control`,
                {
                    kind:'codex-account',
                    action,
                    requestId,
                    ...actor,
                },
                9000,
            )) as CodexAccountReply
        } catch {
            throw new CodexAccountError('unavailable')
        }

        if (!reply?.ok) {
            if (
                reply?.ok === false
                && ['busy', 'invalid', 'not-found', 'storage-full'].includes(reply.code)
            )
                throw new CodexAccountError(reply.code)

            throw new CodexAccountError('unavailable')
        }

        if (
            reply.requestId !== requestId
            || reply.customerId !== actor.customerId
            || reply.profileScope !== actor.profileScope
        )
            throw new CodexAccountError('unavailable')

        return reply
    }

    return {
        start: async actor => {
            const requestId = randomBytes(32).toString('hex')
            const { session } = await request(
                actor,
                'start',
                requestId,
            )

            if (
                !session
                || !codexAccountKey(session.requestId)
                || !codexVerificationUrl(session.verificationUrl)
                || !codexUserCode(session.userCode)
                || !Number.isSafeInteger(session.expiresAt)
                || session.expiresAt <= Date.now()
                || session.expiresAt > Date.now() + 16*60000
            )
                throw new CodexAccountError('unavailable')

            return {
                requestId:session.requestId,
                verificationUrl: session.verificationUrl,
                userCode: session.userCode,
                expiresAt: session.expiresAt,
            }
        },
        status: async (actor, requestId) => {
            const { login } = await request(
                actor,
                'status',
                requestId,
            )

            if (
                !login
                || !['pending','signed-in','expired','failed'].includes(login.state)
            )
                throw new CodexAccountError('unavailable')

            return { state:login.state }
        },
        cancel: async (actor, requestId) => void (await request(
            actor,
            'cancel',
            requestId,
        )),
        account: async actor => {
            const { account } = await request(
                actor,
                'account',
                randomBytes(32).toString('hex'),
            )

            if (
                !account
                || (account.state !== 'signed-in' && account.state !== 'signed-out')
                || (account.planType !== undefined && !/^[a-zA-Z0-9_-]{1,40}$/u.test(account.planType))
            )
                throw new CodexAccountError('unavailable')

            return {
                state: account.state,
                ...(account.planType && { planType: account.planType }),
            }
        },
    }
}
