import { describe,expect,it,vi } from 'vitest'
import { ParticipantMcp } from './participant-mcp.ts'
import { CanvasToolScope } from './canvas-tool-scope.ts'

vi.mock('../models/capability.ts',() => ({getAuthorizedCapabilityRecords:async () => new Map([['canvas',{}]])}))
const binding = {
    organizationId:'org',
    workspaceId:'workspace',
    conversationAssetId:'conversation',
    sessionGeneration:1,
    participantId:'agent',
    runnerId:'runner',
    instanceId:'instance',
    profileId:"profile",
}
const identity = {
    participantId:'agent',
    sessionGeneration:1,
    ownershipEpoch:2,
    ownerId:'owner',
    attemptId:'attempt-1',
}
const intent = {
    kind:'deliver-message',
    actorUserId:'user',
    turnId:'turn',
    participantId:'agent',
} as const
const setup = (toolIntent: 'execute' | 'inspect' = 'inspect') => {
    const rows = new Map<string,unknown>([
        ['META',{
            revision:1,
            settings:{contextMode:'explicit'},
        }],
        ['TURN#turn',{
            settings:{contextMode:'explicit'},
            turnId:'turn',
            recipientParticipantId:'agent',
            userId:'user',
            references:[{assetId:'allowed'}],
        }],
    ])
    let current = true
    const execute = vi.fn(async (args:{asset:string}) => {
        await CanvasToolScope.current().assertReadTargets([args.asset])

        return {asset:args.asset}
    })
    const catalog = {createAgentRegistry:() => ({list:() => [{
        kind:'tool',
        externalSession:true,
        intent:toolIntent,
        name:'read',
        owner:{
            kind:'module',
            moduleId:'canvas',
            capabilityId:'canvas',
        },
        schema:{type:'object'},
        execute,
    }]})}
    const repository = {
        tableName:'sessions',
        read:async (_pk:string,key:string) => rows.get(key),
        replace:(_pk:string,key:string,value:unknown) => ({
            key,
            value,
        }),
        put:(_pk:string,key:string,value:unknown,revision?:number) => ({
            insert: revision === undefined,
            key,
            value,
        }),
        commit:async (ops:{
            key?:string
            insert?:boolean
            value?:unknown
        }[]) => {
            if (!current)
                throw new Error('lease lost')

            if (ops.some(op => op.insert && op.key && rows.has(op.key)))
                throw new Error('conditional write failed')

            for (const op of ops) if (
                op.value
                && op.key
            )
                rows.set(op.key,op.value)
        },
    }
    const bridge = new ParticipantMcp(catalog as never,repository as never,async () => ({
        userId:'user',
        workspaceId:'workspace',
        organizationId:'org',
        fences:[],
    }) as never,async (_repository,_pk,_turnId,source) => source)
    const call = (id:number,asset:string) => bridge.execute(binding,intent as never,identity,{
        jsonrpc:'2.0',
        id,
        method:'tools/call',
        params:{
            name:'read',
            arguments:{asset},
        },
    })

    return {
        call,
        execute,
        rows,
        expire:() => void (current = false),
    }
}
describe('participant MCP',() => {
    it('replays a durable result without invoking the tool twice',async () => {
        const {
            call,
            execute,
        } = setup()
        const first = await call(1,'allowed')
        expect(first).toHaveProperty('result')
        expect(await call(1,'allowed')).toEqual(first)
        expect(await call(1,'changed')).toHaveProperty('error')
        expect(execute).toHaveBeenCalledTimes(1)
    })
    it('rejects stale ownership and limits reads to the original turn',async () => {
        const {
            call,
            execute,
            expire,
        } = setup()
        expect(await call(1,'outside')).toHaveProperty('error')
        expire()
        expect(await call(2,'allowed')).toHaveProperty('error')
        expect(execute).toHaveBeenCalledTimes(1)
    })
})

it('cancels a queued Canvas operation when its authenticated owner expires',async () => {
    vi.useFakeTimers()

    try {
        const {
            call,
            execute,
            expire,
        } = setup()
        let started!: () => void
        const running = new Promise<void>(resolve => void (started = resolve))
        execute.mockImplementationOnce(async () => {
            const signal = CanvasToolScope.current().owner.abort.signal
            started()
            await new Promise<void>((_,reject) => signal.addEventListener('abort',() => reject(new Error('lease lost')),{once:true}))

            return {asset:'unused'}
        })
        const pending = call(3,'allowed')
        await running
        expire()
        await vi.advanceTimersByTimeAsync(10_000)
        expect(await pending).toHaveProperty('error')
        expect(vi.getTimerCount()).toBe(0)
    } finally {
        vi.useRealTimers()
    }
})

it('keeps an ambiguous mutation reserved across different JSON-RPC IDs',async () => {
    const {
        call,
        execute,
        rows,
    } = setup('execute')
    execute.mockRejectedValueOnce(new Error('lost reply'))
    expect(await call(5,'allowed')).toHaveProperty('error')
    expect(await call(6,'allowed')).toHaveProperty('error')
    expect(execute).toHaveBeenCalledTimes(1)
    expect([...rows.entries()].filter(([key]) => key.startsWith('TOOL_EFFECT#')).map(([,value]) => value)).toMatchObject([{state:'outcome-unknown'}])
})

it('records a known tool failure and returns MCP isError to the native caller',async () => {
    const {
        call,
        execute,
        rows,
    } = setup('execute')
    execute.mockResolvedValueOnce({
        status:'error',
        error:{code:'CANVAS_LEASE_LOST'},
    } as never)
    expect(await call(7,'allowed')).toMatchObject({result:{isError:true}})
    expect([...rows.entries()].filter(([key]) => key.startsWith('TOOL_EFFECT#')).map(([,value]) => value)).toMatchObject([{state:'failed'}])
})

it('keeps a legacy chat-only turn from invoking a Canvas tool',async () => {
    const {
        call,
        execute,
        rows,
    } = setup('execute')
    rows.set('INTENT#turn',{
        intent:'chat',
        operationFamilies:[],
        targetAssetIds:[],
    })
    expect(await call(8,'allowed')).toHaveProperty('error')
    expect(execute).not.toHaveBeenCalled()
})
