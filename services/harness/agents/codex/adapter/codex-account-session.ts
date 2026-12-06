import {
    codexAccountKey,
    codexCustomerId,
    codexUserCode,
    codexVerificationUrl,
    type CodexAccountActor,
    type CodexAccountControl,
    type CodexAccountReply,
    type CodexAccountStatus,
    type CodexDeviceSession,
    type CodexLoginStatus,
} from '@lixpi/constants'
import {
    nativeObject,
    type NativeJsonLines,
    type NativeMessage,
} from '@lixpi/agent-runtime/native-harness'

export const CODEX_ACCOUNT_PATH = '/var/lib/lixpi-codex-account'
export const CODEX_EXEC_PORT = 38461
const maxLoginMs = 15 * 60_000
const timeoutMs = 6000
type Session = {
    actor: CodexAccountActor
    device: CodexDeviceSession
    loginId: string
    state: CodexLoginStatus['state']
    storageFull?: boolean
    rpc?: AccountRpc
}
export class CodexAccountStorageFull extends Error {}
export type OpenCodexAccount = (
    actor: CodexAccountActor,
    forLogin: boolean,
) => Promise<NativeJsonLines>

class AccountRpc {
    private id = 0
    private readonly pending = new Map<number, PromiseWithResolvers<NativeMessage>>()
    private done = false
    notification?: (params: NativeMessage) => void
    onClosed?: () => void
    early?: NativeMessage
    constructor(private readonly transport: NativeJsonLines) {
        void this.listen()
    }
    async initialize() {
        await this.call(
            'initialize',
            { clientInfo: {
                name:'lixpi_runner',
                title:'Lixpi',
                version:'1.0',
            } },
        )
        await this.transport.send({ method: 'initialized' })
    }
    private async listen() {
        try {
            while (!this.done) {
                const msg = await this.transport.next()

                if (!msg)
                    break

                if (typeof msg.id === 'number') {
                    const result = nativeObject(msg.result)
                    const pending = this.pending.get(msg.id)

                    if (result)
                        pending?.resolve(result)
                    else
                        pending?.reject(
                            new Error('Codex rejected the account operation.'),
                        )
                } else if (msg.method === 'account/login/completed') {
                    const params = nativeObject(msg.params)

                    if (params) {
                        if (this.notification)
                            this.notification(params)
                        else
                            this.early = params
                    }
                }
            }
        } catch {
            // The close below rejects in-flight operations.
        } finally {
            this.close()
        }
    }
    async call(
        method: string,
        params: NativeMessage,
    ) {
        if (this.done)
            throw new Error('Codex account session closed.')

        const id = ++this.id
        const pending = Promise.withResolvers<NativeMessage>()
        this.pending.set(id, pending)
        const timer = setTimeout(() => this.close(), timeoutMs)

        try {
            await this.transport.send({
                id,
                method,
                params,
            })

            return await pending.promise
        } finally {
            clearTimeout(timer)
            this.pending.delete(id)
        }
    }
    async account(): Promise<CodexAccountStatus> {
        const result = await this.call('account/read', { refreshToken: false })

        if (result.account === null)
            return { state: 'signed-out' }

        const account = nativeObject(result.account)

        if (account?.type !== 'chatgpt')
            throw new Error('Expected a managed ChatGPT account.')

        const planType = typeof account.planType === 'string'
            && /^[a-zA-Z0-9_-]{1,40}$/u.test(account.planType)
            ? account.planType
            : undefined

        return {
            state:'signed-in',
            ...(planType && { planType }),
        }
    }
    close() {
        if (this.done)
            return

        this.done = true

        for (const request of this.pending.values())
            request.reject(
                new Error('Codex account connection closed.'),
            )

        this.transport.endInput()
        this.transport.close()
        this.onClosed?.()
    }
}

export class CodexAccountSessions {
    private readonly sessions = new Map<string, Session>()
    constructor(
        private readonly open: OpenCodexAccount,
        private readonly now = Date.now,
    ) {}
    get active() {
        return [...this.sessions.values()].some(session => session.state === 'pending')
    }
    maintain() {
        const now = this.now()

        for (const [id, session] of this.sessions) {
            if (
                session.state === 'pending'
                && now >= session.device.expiresAt
            )
                this.finish(session, 'expired')

            if (now >= session.device.expiresAt + 60000)
                this.sessions.delete(id)
        }
    }
    close() {
        for (const session of this.sessions.values())
            this.finish(session, 'expired')
    }
    private finish(
        session: Session,
        state: CodexLoginStatus['state'],
    ) {
        session.state = state
        session.rpc?.close()
        session.rpc = undefined
    }
    private async rpc(
        actor: CodexAccountActor,
        forLogin = false,
    ) {
        const rpc = new AccountRpc(await this.open(actor, forLogin))

        try {
            await rpc.initialize()

            return rpc
        } catch (error) {
            rpc.close()

            throw error
        }
    }
    async account(actor: CodexAccountActor): Promise<CodexAccountStatus> {
        const login = [...this.sessions.values()].find(
            s => s.rpc && s.actor.customerId === actor.customerId && s.actor.profileScope === actor.profileScope,
        )

        if (login?.rpc)
            return login.rpc.account()

        const rpc = await this.rpc(actor)

        try {
            return await rpc.account()
        } finally {
            rpc.close()
        }
    }
    async control(
        request: CodexAccountControl,
        hasCapacity: boolean,
    ): Promise<CodexAccountReply> {
        this.maintain()
        const {
            action,
            requestId,
            customerId,
            profileScope,
        } = request

        if (
            !codexCustomerId(customerId)
            || !codexAccountKey(requestId)
            || !codexAccountKey(profileScope)
        )
            return {
                ok:false,
                code:'invalid',
            }

        const actor = {
            customerId,
            profileScope,
        }
        const success = {
            ok:true as const,
            requestId,
            ...actor,
        }
        const saved = this.sessions.get(requestId)

        if (
            saved
            && (saved.actor.customerId !== customerId || saved.actor.profileScope !== profileScope)
        )
            return {
                ok:false,
                code:'not-found',
            }

        if (action === 'account')
            return {
                ...success,
                account:await this.account(actor),
            }

        if (
            action === 'status'
            && saved?.storageFull
        )
            return {
                ok:false,
                code:'storage-full',
            }

        if (action === 'status')
            return saved ? {
                ...success,
                login: { state:saved.state },
            } : {
                ok:false,
                code:'not-found',
            }

        if (action === 'cancel') {
            if (!saved)
                return {
                    ok:false,
                    code:'not-found',
                }

            if (saved.state === 'pending') {
                try {
                    await saved.rpc?.call('account/login/cancel', { loginId: saved.loginId })
                } finally {
                    this.finish(saved, 'expired')
                }
            }

            return success
        }

        if (action !== 'start')
            return {
                ok:false,
                code:'invalid',
            }

        if (saved)
            return saved.state === 'pending' ? {
                ...success,
                session:saved.device,
            } : {
                ok:false,
                code:'not-found',
            }

        const sameActor = [...this.sessions.values()].find(
            session => session.state === 'pending' && session.actor.customerId === customerId && session.actor.profileScope === profileScope,
        )

        if (sameActor)
            return {
                ...success,
                session:sameActor.device,
            }

        if (
            !hasCapacity
            || this.active
            || this.sessions.size >= 64
        )
            return {
                ok:false,
                code:'busy',
            }

        const rpc = await this.rpc(actor, true)

        try {
            const start = await rpc.call('account/login/start', { type: 'chatgptDeviceCode' })

            if (
                start.type !== 'chatgptDeviceCode'
                || typeof start.loginId !== 'string'
                || !/^[a-zA-Z0-9-]{1,128}$/u.test(start.loginId)
                || !codexVerificationUrl(start.verificationUrl)
                || !codexUserCode(start.userCode)
            )
                throw new Error('Codex returned an invalid device challenge.')

            const session: Session = {
                actor,
                loginId:start.loginId,
                state:'pending',
                device:{
                    requestId,
                    verificationUrl:start.verificationUrl,
                    userCode:start.userCode,
                    expiresAt:this.now()+maxLoginMs,
                },
                rpc,
            }
            this.sessions.set(requestId, session)
            rpc.onClosed = () => {
                if (session.state === 'pending')
                    this.finish(session, 'failed')
            }
            rpc.notification = params => {
                if (
                    params.loginId !== session.loginId
                    || session.state !== 'pending'
                )
                    return

                if (params.success !== true) {
                    const message = typeof params.error === 'string' ? params.error : ''
                    session.storageFull = /no space left|disk quota exceeded|ENOSPC|EDQUOT|os error (?:28|122)\b/iu.test(message)
                    const stage = session.storageFull
                        ? 'storage-full'
                        : /device code exchange failed/iu.test(message)
                            ? 'oauth-exchange'
                            : /device auth (?:failed|timed out)/iu.test(message)
                                ? 'device-poll'
                                : /workspace routing|account changed before/iu.test(message)
                                    ? 'workspace-check'
                                    : 'vendor-failure'
                    process.stderr.write(`Codex device sign-in failed (${stage}).\n`)
                    this.finish(session, 'failed')

                    return
                }

                void (async () => {
                    try {
                        const account = await rpc.account()

                        if (session.state === 'pending')
                            this.finish(session, account.state === 'signed-in' ? 'signed-in':'failed')
                    } catch { if (session.state === 'pending')
                        this.finish(session, 'failed') }
                })()
            }

            if (rpc.early)
                rpc.notification(rpc.early)

            return {
                ...success,
                session:session.device,
            }
        } catch (error) {
            rpc.close()

            throw error
        }
    }
}
