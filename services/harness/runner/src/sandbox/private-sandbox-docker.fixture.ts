import { log as debugLog } from '@lixpi/debug-tools'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
    randomBytes,
    randomUUID,
} from 'node:crypto'
import {
    mkdtemp,
    rm,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'
import {
    AGENT_PRIVATE_SANDBOX_NO_BILLING,
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    type AgentPrivateSandboxOperation,
} from '@lixpi/constants'
import { AgentRunner } from '../agent-runner.ts'
import {
    type RunnerControlReply,
    type RunnerTarget,
} from '../runner-protocol.ts'
import { FileRunnerState } from '../runner-state.ts'
import {
    SANDBOX_LABELS,
    sandboxInstanceId,
    sandboxVolumeNames,
} from './sandbox-container-spec.ts'
import { DockerSandboxEngine } from './sandbox-engine.ts'
import {
    type SandboxLaunchRequest,
} from './sandbox-types.ts'

const image = process.env.LIXPI_PRIVATE_SANDBOX_PROOF_IMAGE
const socket = '/var/run/docker.sock'
const docker = promisify(execFile)
assert(image && /^[^\s@]+@sha256:[a-f0-9]{64}$/.test(image))

const runnerId = `private-scratch-proof-${randomUUID()}`
const state = await mkdtemp(
    join(
        tmpdir(),
        'runner-proof-',
    ),
)
const engine = new DockerSandboxEngine(socket, image)
const customerId = 'fixture-account'
const createRunner = () =>
    new AgentRunner(
        {
            runnerId,
            location: 'lixpi-hosted',
            network: 'unused-by-private-tools',
            capacity: 2,
            allowedCustomerIds: [customerId],
            sandboxUser: '1001:1001',
            grantRoots: [],
            protectedPaths: [],
            limits: {
                memoryBytes: 64 * 1024 * 1024,
                cpus: 1,
                pids: 16,
                tmpBytes: 4 * 1024 * 1024,
            },
            stopTimeoutSeconds: 1,
            maxLeaseMs: 30_000,
            profiles: [{
                profileId: 'fixture-tools',
                owner: 'lixpi',
                harness: 'lixpi',
                image,
                privateTools: true,
                authModes: ['lixpi-metered'],
                environment: {},
                command: [],
            }],
        },
        {
            engine,
            store: new FileRunnerState(state),
            resolvePath: async () => {
                throw new Error('A private tool must never resolve a host grant.')
            },
            readSourceIdentity: async () => {
                throw new Error('A private tool must never read host grant metadata.')
            },
        },
    )

const request = (attempt: string) => {
    const launch: SandboxLaunchRequest = {
        launchRequestId: `${runnerId}-${attempt}`,
        customerId,
        organizationId: 'fixture-org',
        workspaceId: 'fixture-workspace',
        conversationId: 'fixture-conversation',
        sessionGeneration: 1,
        participantId: CONVERSATION_DEFAULT_PARTICIPANT_ID,
        profileId: 'fixture-tools',
        authMode: 'lixpi-metered',
        billingPrincipalId: AGENT_PRIVATE_SANDBOX_NO_BILLING,
        grants: [],
        privateTools: true,
    }
    const target: RunnerTarget = {
        instanceId: sandboxInstanceId(customerId, launch.launchRequestId),
        customerId,
        organizationId: launch.organizationId,
        workspaceId: launch.workspaceId,
        conversationId: launch.conversationId,
        sessionGeneration: launch.sessionGeneration,
        participantId: launch.participantId,
    }

    return {
        launch,
        target,
    }
}
const first = request('one')
const second = request('two')
const operations: Promise<RunnerControlReply>[] = []
let runner = createRunner()
const attached = (
    target: RunnerTarget,
    operation: AgentPrivateSandboxOperation,
    duration = 7_000,
    operationId = randomBytes(32).toString('hex'),
) =>
    runner.control({
        kind: 'private-tool',
        target,
        operationId,
        expiresAt: Date.now() + duration,
        operation,
    })

try {
    const foreign = (await engine.list()).filter(container => container.labels[SANDBOX_LABELS.runnerId] !== runnerId)
    assert.equal(
        foreign.length,
        0,
        'Use a daemon without existing Lixpi sandbox containers.',
    )
    await runner.initialize()
    runner.setEnrolled(true)

    for (const attempt of [first, second]) {
        assert.equal(
            (await runner.control({
                kind: 'launch',
                request: attempt.launch,
                launchExpiresAt: Date.now() + 7_000,
                leaseExpiresAt: Date.now() + 29_000,
            })).ok,
            true,
        )
    }

    assert.deepEqual(
        await attached(
            first.target,
            {
                kind: 'write',
                name: 'note.txt',
                text: 'one file\n',
            },
        ),
        {
            ok: true,
            privateTool: {
                text: '',
                exitCode: 0,
            },
        },
    )
    runner = createRunner()
    await runner.initialize()
    runner.setEnrolled(true)

    assert.deepEqual(
        await attached(
            first.target,
            {
                kind: 'read',
                name: 'note.txt',
            },
        ),
        {
            ok: true,
            privateTool: {
                text: 'one file\n',
                exitCode: 0,
            },
        },
    )
    assert.deepEqual(
        await attached(second.target, { kind: 'list' }),
        {
            ok: true,
            privateTool: {
                text: '',
                exitCode: 0,
            },
        },
    )

    const result = await attached(
        first.target,
        {
            kind: 'script',
            script: [
                'set -eu',
                'test "$(id -u)" -eq 1001 || { echo "unexpected user"; exit 1; }',
                'test ! -S /var/run/docker.sock || { echo "engine socket present"; exit 1; }',
                'test ! -e /root/.aws || { echo "root credential directory present"; exit 1; }',
                'test ! -e /home/agent/.aws || { echo "agent credential directory present"; exit 1; }',
                'test -z "${AWS_ACCESS_KEY_ID:-}${AWS_CONTAINER_CREDENTIALS_RELATIVE_URI:-}${NATS_AGENT_RUNNER_NKEY_SEED:-}" || { echo "credential variable present"; exit 1; }',
                'test -z "$(ip route)" || { echo "IPv4 route present"; exit 1; }',
                'test -z "$(ip -6 route | grep -v "dev lo")" || { echo "non-loopback IPv6 route present"; exit 1; }',
                'test -r /files/note.txt || { echo "missing attempt file"; exit 1; }',
                'sed "s/paste/processed/" /scratch/input.txt',
            ].join('\n'),
            input: 'paste π\n',
        },
    )
    assert.deepEqual(
        result,
        {
            ok: true,
            privateTool: {
                text: 'processed π\n',
                exitCode: 0,
            },
        },
    )
    debugLog('Verified exact pasted-script output, non-root execution, disabled network, no mounted credentials or Docker socket, scratch reuse after a controller reconnect, and private folder isolation.')

    const slow = attached(
        first.target,
        {
            kind: 'script',
            script: 'sleep 25',
            input: '',
        },
        5_000,
    )
    operations.push(slow)
    let containerId: string | undefined
    const until = Date.now() + 4_000

    while (
        !containerId
        && Date.now() < until
    ) {
        containerId = (await engine.list()).find(
            container => (
                container.labels[SANDBOX_LABELS.runnerId] === runnerId
                && container.labels[SANDBOX_LABELS.instanceId] === first.target.instanceId
                && container.labels[SANDBOX_LABELS.privateOperation]
                && container.state === 'running'
            ),
        )?.id

        if (!containerId)
            await setTimeout(50)
    }

    assert(containerId, 'Expected to observe a real running command before timeout.')
    const { stdout } = await docker('/usr/bin/docker', ['--host', `unix://${socket}`, 'container', 'inspect', '--format', '{{json .}}', containerId])
    const container = JSON.parse(stdout) as {
        HostConfig: {
            NetworkMode: string
            ReadonlyRootfs: boolean
            Privileged: boolean
        }
        Mounts: {
            Type: string
            Destination: string
            RW: boolean
        }[]
    }
    assert.equal(container.HostConfig.NetworkMode, 'none')
    assert.equal(container.HostConfig.ReadonlyRootfs, true)
    assert.equal(container.HostConfig.Privileged, false)
    assert.equal(
        container.Mounts.some(mount => mount.Type === 'bind' || (mount.Type === 'volume' && (mount.Destination !== '/files' || mount.RW))),
        false,
    )
    assert.equal((await slow).ok, false)
    assert.equal(
        (await engine.list()).some(candidate => candidate.labels[SANDBOX_LABELS.instanceId] === first.target.instanceId),
        false,
    )
    debugLog('Observed a running child, confirmed timeout, and verified removal of its container and private holder.')

    const operation = {
        kind: 'write' as const,
        name: 'loss.txt',
        text: 'attempt-only text',
    }
    const operationId = randomBytes(32).toString('hex')
    assert.equal((await attached(
        second.target,
        operation,
        7_000,
        operationId,
    )).ok, true)
    const lostHolder = (await engine.list()).find(
        candidate => (
            candidate.labels[SANDBOX_LABELS.runnerId] === runnerId
            && candidate.labels[SANDBOX_LABELS.instanceId] === second.target.instanceId
            && candidate.labels[SANDBOX_LABELS.privateOperation] === undefined
        ),
    )
    assert(lostHolder)
    await engine.remove(lostHolder.id)

    assert.equal((await attached(
        second.target,
        operation,
        7_000,
        operationId,
    )).ok, false)
    assert.equal((await attached(
        second.target,
        {
            kind: 'read',
            name: 'loss.txt',
        },
    )).ok, false)
    debugLog('Verified that losing an attempt holder invalidates its folder, including any previous operation result.')
} finally {
    try {
        await Promise.allSettled(operations)
        await runner.shutdown()
        const { stdout } = await docker(
            '/usr/bin/docker',
            ['--host', `unix://${socket}`, 'volume', 'ls', '--quiet', '--filter', `label=${SANDBOX_LABELS.runnerId}=${runnerId}`],
        )
        assert.equal(
            stdout.trim(),
            '',
            `Expected cleanup of ${[first, second].map(attempt => sandboxVolumeNames(attempt.target.instanceId).scratch).join(', ')}.`,
        )
        assert.equal(
            (await engine.list()).some(container => container.labels[SANDBOX_LABELS.runnerId] === runnerId),
            false,
        )
        debugLog('Confirmed removal of all proof-owned volumes and containers.')
    } finally {
        await rm(
            state,
            {
                recursive: true,
                force: true,
            },
        )
    }
}
