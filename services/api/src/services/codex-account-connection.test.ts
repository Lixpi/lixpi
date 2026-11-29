import { describe, expect, it, vi } from 'vitest'
import { createCodexAccountPort } from './codex-account-connection.ts'
import { type CodexAccountControl } from '@lixpi/constants'

const actor = {
    customerId:'customer-1',
    profileScope:'a'.repeat(64),
}
const enrollment = {
    runnerId:'customer-runner',
    location:'customer' as const,
    customerId:actor.customerId,
    publicKey:'test',
    profileIds:['codex-local'],
    capabilities:['codex-customer-sign-in' as const],
}
const port = (request: (subject:string, input:CodexAccountControl, timeout:number)=>Promise<unknown>) => createCodexAccountPort({
    runnerId:enrollment.runnerId,
    directory:{enrollment:()=>enrollment},
    requester:{request},
})
describe('Codex Settings connection',()=>{
    it('routes only the signed-enrolled customer and strips provider-only fields from account reads',async()=>{
        const call = vi.fn(async (_subject:string, input:CodexAccountControl)=>({
            ...input,
            ok:true,
            account:{
                state:'signed-in',
                planType:'pro',
                email:'hidden',
                token:'synthetic',
            },
        }))
        const api = port(call)
        await expect(api.account({
            ...actor,
            customerId:'another',
        })).rejects.toMatchObject({code:'unavailable'})
        expect(call).not.toHaveBeenCalled()
        expect(await api.account(actor)).toEqual({
            state:'signed-in',
            planType:'pro',
        })
        expect(call).toHaveBeenCalledWith(`conversation.runner.${Buffer.from(enrollment.runnerId).toString('hex')}.control`,expect.objectContaining({
            kind:'codex-account',
            action:'account',
            ...actor,
        }),9000)
    })
    it('preserves the runner storage error before and after device approval',async()=>{
        const api = port(async()=>({
            ok:false,
            code:'storage-full',
        }))
        await expect(api.start(actor)).rejects.toMatchObject({code:'storage-full'})
        await expect(api.status(actor,'b'.repeat(64))).rejects.toMatchObject({code:'storage-full'})
    })
    it('requires the native device URL and a response scoped to the authenticated actor and request',async()=>{
        const response = async (_subject:string, input:CodexAccountControl)=>({
            ...input,
            ok:true,
            session:{
                requestId:input.requestId,
                userCode:'ABCD-1234',
                verificationUrl:'https://example.com/device',
                expiresAt:Date.now()+60000,
            },
        })
        await expect(port(response).start(actor)).rejects.toMatchObject({code:'unavailable'})
        await expect(port(async (...args)=>({
            ...await response(args[0],args[1]),
            profileScope:'d'.repeat(64),
        })).status(actor,'b'.repeat(64))).rejects.toMatchObject({code:'unavailable'})
    })
})

