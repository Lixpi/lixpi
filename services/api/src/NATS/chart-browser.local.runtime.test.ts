import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { info } from '@lixpi/debug-tools'
import { NATS_SUBJECTS, type Workspace, type ChartCanvasNode, resolveCanvasChart } from '@lixpi/constants'
import { connectAgentProofClient, createShelbyLocalProofWorkspace, readShelbyLocalProofIdentity, seedShelbyLocalProofEffects } from './live-agent-session-local-fixture.ts'

it.runIf(process.env.LIXPI_CHART_BROWSER_LOCAL==='true')('persists a snapshot and a live chart in an authenticated workspace', async()=>{
    const {
        request,
        close,
    }=await connectAgentProofClient(await readShelbyLocalProofIdentity())
    const subjects=NATS_SUBJECTS.WORKSPACE_SUBJECTS
    const workspace=await createShelbyLocalProofWorkspace(request)

    const {workspaceId}=workspace
    const read=()=>request<Workspace>(subjects.GET_WORKSPACE,{workspaceId})
    const interactive=process.env.LIXPI_CHART_INTERACTIVE==='true'

    try{

        if(interactive)
            await seedShelbyLocalProofEffects(request,workspace)

        const nodeId=randomUUID()
        const snapshot:ChartCanvasNode={
            type:'chart',
            nodeId,
            position:{
                x:80,
                y:340,
            },
            dimensions:{
                width:360,
                height:300,
            },
            chart:{
                kind:'bar',
                title:'Daily count',
                columns:['Day','Count'],
                rows:[['Monday',3],['Tuesday',8]],
            },
        }
        const live:ChartCanvasNode={
            ...snapshot,
            nodeId:randomUUID(),
            position:{
                x:480,
                y:340,
            },
            chart:{
                ...snapshot.chart,
                title:'Live trend',
                kind:'line',
                source:{nodeId},
            },
        }
        const save=async()=>{
            const current=await read()
            const result=await request(subjects.UPDATE_CANVAS_STATE,{
                workspaceId,
                expectedCanvasStateUpdatedAt:current.canvasStateUpdatedAt??current.updatedAt,
                canvasState:{
                    ...current.canvasState,
                    nodes:[...current.canvasState.nodes.filter(n=>n.type!=='chart'),snapshot,live],
                },
            })
            expect(result).toMatchObject({success:true})
        }
        await save()
        const nodes=(await read()).canvasState.nodes
        expect(nodes).toEqual(expect.arrayContaining([expect.objectContaining(snapshot),expect.objectContaining(live)]))

        if(interactive){
            info('Chart browser ready',workspaceId)
            await delay(45000)
        }

        snapshot.chart.rows[1]=['Tuesday',42]
        await save()
        const updated=(await read()).canvasState.nodes
        expect(resolveCanvasChart(live.chart,updated)?.rows[1]).toEqual(['Tuesday',42])

        if(interactive)
            await delay(45000)
    }finally{
        try{
            await request(subjects.DELETE_WORKSPACE,{workspaceId})
        }finally{
            await close()
        }
    }
},260000)
