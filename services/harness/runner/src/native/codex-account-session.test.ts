import { describe, expect, it, vi } from 'vitest'
import { type CodexAccountControl } from '@lixpi/constants'
import { CodexAccountSessions } from 'lixpi-codex/account-session'
import { type NativeMessage } from '@lixpi/agent-runtime/native-harness'

const actor = {
    customerId:'customer-1',
    profileScope:'a'.repeat(64),
}
const request = (action:CodexAccountControl['action'], id='b'.repeat(64)):CodexAccountControl => ({
    ...actor,
    action,
    kind:'codex-account',
    requestId:id,
})
const fixture = () => {
    let receive = Promise.withResolvers<NativeMessage | null>()
    const reply = (message: NativeMessage | null) => receive.resolve(message)
    let planType: string | undefined
    let now = 0
    const send = vi.fn(async (message: NativeMessage) => {
        if (typeof message.id !== 'number')
            return

        const result = message.method === 'account/read' ? { account:planType ? {
            type:'chatgpt',
            planType,
            email:'hidden@example.test',
        } : null } :
            message.method === 'account/login/start' ? {
                type:'chatgptDeviceCode',
                loginId:'opaque',
                verificationUrl:'https://auth.openai.com/codex/device',
                userCode:'ABCD-1234',
            } : {}
        reply({
            id:message.id,
            result,
        })
    })
    const open = vi.fn(async () => ({
        send,
        sendText:async () => {},
        endInput:() => {},
        close:() => reply(null),
        next:async () => { const next = await receive.promise; receive = Promise.withResolvers()

        return next },
    }))
    const sessions = new CodexAccountSessions(open, () => now)

    return {
        sessions,
        open,
        send,
        reply,
        advance:() => void (now += 15*60000),
        signIn:() => { planType='plus'; reply({
            method:'account/login/completed',
            params:{
                loginId:'opaque',
                success:true,
            },
        }) },
    }
}

describe('Codex managed account sessions', () => {
    it('reuses the running device flow for retries and verifies the account independently of the notification',async () => {
        const f = fixture()
        const first = await f.sessions.control(request('start'),true)
        const retry = await f.sessions.control(request('start','c'.repeat(64)),false)
        expect(first.ok && first.session).toEqual(retry.ok && retry.session)
        expect(f.open).toHaveBeenCalledTimes(1)
        expect(await f.sessions.control({
            ...request('status'),
            profileScope:'d'.repeat(64),
        },true)).toEqual({
            ok:false,
            code:'not-found',
        })
        f.signIn()
        await vi.waitFor(async () => expect(await f.sessions.control(request('status'),true)).toMatchObject({login:{state:'signed-in'}}))
        expect(f.send.mock.calls.some(([msg])=> msg.method === 'account/read')).toBe(true)
    })
    it('requests a preflight before login and returns file exhaustion after the provider approves a device',async () => {
        const f = fixture()
        await f.sessions.control(request('start'),true)
        expect(f.open).toHaveBeenCalledWith(actor,true)
        f.reply({
            method:'account/login/completed',
            params:{
                loginId:'opaque',
                success:false,
                error:'No space left on device (os error 28)',
            },
        })
        await vi.waitFor(async () => expect(await f.sessions.control(request('status'),false)).toEqual({
            ok:false,
            code:'storage-full',
        }))
    })
    it('expires device flows and fails a login immediately if the vendor process disconnects',async () => {
        const f = fixture()
        await f.sessions.control(request('start'),true)
        f.advance()
        expect(await f.sessions.control(request('status'),false)).toMatchObject({login:{state:'expired'}})
        const g = fixture()
        await g.sessions.control(request('start'),true)
        g.reply(null)
        await vi.waitFor(async () => expect(await g.sessions.control(request('status'),true)).toMatchObject({login:{state:'failed'}}))
    })
    it('cancels using the vendor login ID and enforces capacity for new device sessions',async () => {
        const f = fixture()
        expect(await f.sessions.control(request('start'),false)).toEqual({
            ok:false,
            code:'busy',
        })
        await f.sessions.control(request('start'),true)
        await f.sessions.control(request('cancel'),true)
        expect(f.send).toHaveBeenCalledWith(expect.objectContaining({
            method:'account/login/cancel',
            params:{loginId:'opaque'},
        }))
        expect(await f.sessions.control(request('status'),false)).toMatchObject({login:{state:'expired'}})
    })
})

