import { log as debugLog } from '@lixpi/debug-tools'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
    mkdtemp,
    rm,
    writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'
import {
    type ConversationParticipantDelivery,
    type ConversationParticipantExecutionRequest,
} from '@lixpi/constants'
import { AgentRunner } from '../agent-runner.ts'
import {
    runnerSubjectToken,
    type RunnerTarget,
} from '../runner-protocol.ts'
import { FileRunnerState } from '../runner-state.ts'
import {
    SANDBOX_LABELS,
    sandboxInstanceId,
} from '../sandbox/sandbox-container-spec.ts'
import { DockerSandboxEngine } from '../sandbox/sandbox-engine.ts'
import {
    type SandboxLaunchRequest,
} from '../sandbox/sandbox-types.ts'
import { NativeRunnerParticipants } from './native-runner-participants.ts'
import { SandboxMcpRelays } from './sandbox-mcp-relay.ts'

const image = process.env.LIXPI_PRIVATE_SANDBOX_PROOF_IMAGE
assert(image && /^[^\s@]+@sha256:[a-f0-9]{64}$/.test(image))
const socket = '/var/run/docker.sock'
const runnerId = `custom-agent-proof-${randomUUID()}`
const stateDirectory = await mkdtemp(
    join(
        tmpdir(),
        'custom-runner-proof-',
    ),
)
const sentinel = join(stateDirectory, 'ungranted-fixture.txt')
const state = new FileRunnerState(stateDirectory)
const engine = new DockerSandboxEngine(socket, image)
const captured = Promise.withResolvers<ConversationParticipantExecutionRequest>()
const docker = async (...args: string[]) => (await promisify(execFile)(
    '/usr/bin/docker',
    ['--host', `unix://${socket}`, ...args],
    { timeout: 10_000 },
)).stdout.trim()
const ownerId = (target: RunnerTarget) => `conversation.participant.${runnerSubjectToken(runnerId)}.${runnerSubjectToken(target.instanceId)}`
const authMode = 'customer-sign-in'
const sandboxUser = '1001:1001'
const mcp = new SandboxMcpRelays(stateDirectory, sandboxUser)
type DeliveryHandler = (
    delivery: ConversationParticipantDelivery,
    message: {
        subject: string
        data: Buffer
    },
) => Promise<{ status: string }>
const routes = new Map<string, DeliveryHandler>()

const fixtureAdapter = (version: number) => `
const read = require('node:readline').createInterface({input:process.stdin})
const fs = require('node:fs')
const send = frame => console.log(JSON.stringify({protocolVersion:${version},...frame}))
read.on('line', line => {
    const {id,method,params} = JSON.parse(line)
    if (method === 'hello') send({id,result:{authMode:params.authMode,resumeHandle:'fixture-thread',operations:['prompt']}})
    if (method === 'start') {
        send({id,result:{turnId:params.turnId,accepted:true}})
        const isolated = !fs.existsSync(process.argv[1]) && !fs.existsSync('/var/run/docker.sock') && process.getuid() === 1001
        send({kind:'turn-finished',turnId:params.turnId,outcome:isolated?'completed':'failed',text:params.text.toUpperCase()})
    }
})
`

const requestFor = (name: string) => {
    const request: SandboxLaunchRequest = {
        customerId: 'fixture-account',
        organizationId: 'fixture-organization',
        workspaceId: 'fixture-workspace',
        conversationId: 'fixture-conversation',
        participantId: name,
        sessionGeneration: 1,
        launchRequestId: `${runnerId}-${name}`,
        profileId: name,
        authMode,
        billingPrincipalId: 'fixture-billing',
        grants: [],
    }
    const target: RunnerTarget = {
        customerId: request.customerId,
        organizationId: request.organizationId,
        workspaceId: request.workspaceId,
        conversationId: request.conversationId,
        participantId: request.participantId,
        sessionGeneration: request.sessionGeneration,
        instanceId: sandboxInstanceId(request.customerId, request.launchRequestId),
    }

    return {
        request,
        target,
    }
}

const good = requestFor('valid')
const bad = requestFor('invalid')
const delivery: ConversationParticipantDelivery = {
    protocolVersion: 1,
    workspaceId: good.target.workspaceId,
    conversationAssetId: good.target.conversationId,
    participantId: good.target.participantId,
    sessionGeneration: 1,
    intentSeq: 12,
    attemptId: 'fixture-attempt',
    commandId: 'fixture-command',
    kind: 'deliver-message',
}

const transport = {
    onReconnect: () => () => {},
    reply: (subject: string, handler: DeliveryHandler) => {
        assert.equal(subject, `${ownerId(good.target)}.deliver`)
        routes.set(subject, handler)

        return { unsubscribe: () => routes.delete(subject) }
    },
    request: async (subject: string, request: ConversationParticipantExecutionRequest) => {
        assert.equal(subject, `${ownerId(good.target)}.execution`)
        assert.equal(request.conversationAssetId, delivery.conversationAssetId)
        assert.equal(request.participantId, delivery.participantId)
        assert.equal(request.intentSeq, delivery.intentSeq)

        if (request.kind === 'accept')
            return {
                grant: {
                    ...delivery,
                    ownerId: subject,
                    ownershipEpoch: 1,
                    leaseExpiresAt: Date.now() + 10_000,
                    duplicate: false,
                },
                content: {
                    kind: 'deliver-message',
                    instruction: 'Custom prompt',
                    references: [],
                },
            }

        if (request.kind === 'renew')
            return {
                leaseExpiresAt: Date.now() + 10_000,
                ...(request.nativeStart && { nativeStartGranted: true }),
            }

        if (request.kind === 'finish')
            captured.resolve(request)

        return {}
    },
}

let runner: AgentRunner | undefined
let workers: NativeRunnerParticipants | undefined
let network: string | undefined

try {
    assert.equal(
        (await engine.list()).length,
        0,
        'Use a test daemon without existing Lixpi sandbox containers.',
    )
    await writeFile(sentinel, 'Trusted controller test fixture')
    network = await docker(
        'network',
        'create',
        '--internal',
        '--label',
        `lixpi.custom-proof=${runnerId}`,
        runnerId,
    )
    runner = new AgentRunner(
        {
            runnerId,
            location: 'customer',
            network: runnerId,
            capacity: 2,
            maxLeaseMs: 30_000,
            allowedCustomerIds: [good.target.customerId],
            sandboxUser,
            grantRoots: [],
            protectedPaths: [],
            limits: {
                memoryBytes: 64 * 1024 * 1024,
                pids: 32,
                cpus: 1,
                tmpBytes: 4 * 1024 * 1024,
            },
            stopTimeoutSeconds: 1,
            profiles: [good, bad].map(
                (entry, index) => ({
                    profileId: entry.request.profileId,
                    harness: 'custom',
                    owner: 'customer',
                    authModes: [authMode],
                    image,
                    command: ['/bin/sleep', 'infinity'],
                    environment: {},
                    customAdapter: {
                        version: 1,
                        command: ['/usr/local/bin/node', '-e', fixtureAdapter(1 + index), sentinel],
                    },
                }),
            ),
        },
        {
            engine,
            store: state,
            resolvePath: async () => { throw new Error('Unexpected host grant.') },
            readSourceIdentity: async () => { throw new Error('Unexpected host file lookup.') },
        },
    )
    workers = new NativeRunnerParticipants(
        socket,
        runner,
        transport as unknown as ConstructorParameters<typeof NativeRunnerParticipants>[2],
        state,
        mcp,
    )
    await runner.initialize()
    runner.setEnrolled(true)

    for (const { request } of [good, bad]) {
        const launched = await runner.control({
            kind: 'launch',
            request,
            leaseExpiresAt: Date.now() + 29_000,
            launchExpiresAt: Date.now() + 10_000,
        })
        assert(launched.ok && 'instance' in launched && launched.instance.availability === 'starting')
    }

    await workers.maintain()
    const until = Date.now() + 12_000
    let binding
    let badStopped = false

    while (Date.now() < until) {
        const valid = await runner.control({
            kind: 'inspect',
            target: good.target,
        })
        const invalid = await runner.control({
            kind: 'inspect',
            target: bad.target,
        })
        binding = valid.ok
            && 'instance' in valid
            ? valid.instance.nativeBinding
            : undefined
        badStopped = invalid.ok
            && 'instance' in invalid
            && invalid.instance.availability === 'stopped'
            && !invalid.instance.nativeBinding

        if (
            binding
            && badStopped
        )
            break

        await setTimeout(25)
    }

    assert(binding && badStopped, 'Expected a real custom handshake and removal of the incompatible adapter.')
    assert.deepEqual(
        binding,
        {
            customProtocolVersion: 1,
            nativeResumeHandle: 'fixture-thread',
            supportedOperations: ['prompt'],
        },
    )
    const bound = await runner.control({
        kind: 'bind',
        target: good.target,
        binding,
    })
    assert(bound.ok && 'instance' in bound && bound.instance.availability === 'ready')

    const subject = `${ownerId(good.target)}.deliver`
    const offer = routes.get(subject)
    assert(offer)
    assert.equal(
        routes.has(`${ownerId(bad.target)}.deliver`),
        false,
    )
    assert.deepEqual(await offer(
        delivery,
        {
            subject,
            data: Buffer.from(
                JSON.stringify(delivery),
            ),
        },
    ), { status: 'offered' })
    const finish = await Promise.race([captured.promise, setTimeout(
        5000,
        undefined,
        { ref: false },
    )])
    assert(finish?.kind === 'finish' && finish.outcome === 'completed' && finish.assistantText === 'CUSTOM PROMPT')
    debugLog('Verified a real customer container negotiating, binding and completing an addressed prompt without model metadata, socket or an ungranted host file.')
    debugLog('Verified an incompatible adapter never advertised a participant and its container was stopped.')
} finally {
    try {
        workers?.close()

        if (runner) {
            for (const { target } of [good, bad])
                await runner.control({
                    kind: 'stop',
                    target,
                    clearState: true,
                })

            await runner.shutdown()
        }

        assert(!(await engine.list()).some(container => container.labels[SANDBOX_LABELS.runnerId] === runnerId))

        if (network)
            await docker(
                'network',
                'rm',
                network,
            )

        assert.equal(await docker(
            'volume',
            'ls',
            '--quiet',
            '--filter',
            `label=${SANDBOX_LABELS.runnerId}=${runnerId}`,
        ), '')
        debugLog('Removed all proof-owned containers, volumes and network.')
    } finally {
        await rm(
            stateDirectory,
            {
                recursive: true,
                force: true,
            },
        )
    }
}
