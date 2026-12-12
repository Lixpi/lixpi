import {
    createHash,
    randomUUID,
} from 'node:crypto'
import { spawn } from 'node:child_process'
import {
    type CodexAccountActor,
} from '@lixpi/constants'
import { NativeJsonLinesProcess } from './native-json-lines.ts'
import { CODEX_ACCOUNT_PATH } from 'lixpi-codex/account-session'
import { codexNativeSubagentArguments } from 'lixpi-codex/adapter'
import { codexMcpArguments } from './sandbox-mcp-relay.ts'
import {
    type SandboxVolume,
} from '../sandbox/sandbox-container-spec.ts'
import {
    type SandboxRunnerConfig,
} from '../sandbox/sandbox-types.ts'
import {
    SHARED_RELAY_DIRECTORY,
    type SharedNativeWorkload,
} from './shared-native-environments.ts'

export type CodexParticipantAccount = {
    sandboxUser: string
    image: string
    runnerId: string
    volume: string
    memoryBytes: number
    cpus: number
    pids: number
    tmpBytes: number
    relay?: boolean
    nativeSubagents?: boolean
}

export const codexAccountVolume = (
    runnerId: string,
    actor: CodexAccountActor,
): SandboxVolume => {
    const key = createHash('sha256')
        .update(
            JSON.stringify([runnerId, actor.customerId, actor.profileScope]),
        )
        .digest('hex')

    return {
        name:`lixpi-codex-account-${key}`,
        labels: {
            'lixpi.codex.account':key,
            'lixpi.codex.runner':runnerId,
        },
    }
}
export const codexTranscriptVolume = (instanceId: string) => `lixpi-${instanceId}-codex-home`

export const codexAccountRuntime = (
    config: SandboxRunnerConfig,
    actor: CodexAccountActor,
): CodexParticipantAccount => {
    if (
        config.location !== 'customer'
        || !config.codexSettings
        || !config.allowedCustomerIds.includes(actor.customerId)
        || config.codexSettings.accountScope !== actor.profileScope
    )
        throw new Error('The customer runner does not own this Codex account scope.')

    return {
        ...config.limits,
        sandboxUser:config.sandboxUser,
        image:config.codexSettings.image,
        runnerId:config.runnerId,
        volume:codexAccountVolume(config.runnerId, actor).name,
    }
}

export const codexAccountArguments = (
    runtime: CodexParticipantAccount,
    network: string,
    instanceId?: string,
    containerId?: string,
    shared?: SharedNativeWorkload,
): string[] => {
    if (
        containerId
        && (!instanceId || !/^[a-f0-9]{64}$/u.test(containerId))
    )
        throw new Error('Invalid participant container.')

    if (
        shared
        && (!instanceId || !/^[a-f0-9]{12,64}$/u.test(shared.host) || !shared.port || !shared.token)
    )
        throw new Error('Invalid shared Codex executor.')

    const [uid, gid] = runtime.sandboxUser.split(':')

    return ['run','--rm','--interactive','--init','--pull','never','--read-only','--restart','no','--log-driver','none','--no-healthcheck',
        '--name',`lixpi-codex-account-${randomUUID()}`, '--label','lixpi.sandbox=true','--label',`lixpi.sandbox.runner-id=${runtime.runnerId}`,
        '--label','lixpi.sandbox.codex-account=true', ...(instanceId ? ['--label',`lixpi.sandbox.instance-id=${instanceId}`] : []),
        '--user',runtime.sandboxUser,'--cap-drop','ALL','--security-opt','no-new-privileges','--ipc','private','--cgroupns','private',
        '--memory',String(runtime.memoryBytes),'--memory-swap',String(runtime.memoryBytes),'--cpus',String(runtime.cpus),'--pids-limit',String(runtime.pids),
        '--network',shared
            ? `container:${shared.host}`
            : containerId
                ? `container:${containerId}`
                : network,'--workdir','/tmp',
        '--tmpfs',`/tmp:rw,nosuid,nodev,noexec,size=${runtime.tmpBytes},mode=1777`,
        ...(instanceId ? ['--mount',`type=volume,source=${codexTranscriptVolume(instanceId)},target=/home/agent,volume-nocopy`] : ['--tmpfs',`/home/agent:rw,nosuid,nodev,size=${runtime.tmpBytes},uid=${uid},gid=${gid},mode=0700`]),
        '--mount',`type=volume,source=${runtime.volume},target=${CODEX_ACCOUNT_PATH},volume-nocopy`,
        ...(shared ? ['--env', `LIXPI_CODEX_EXEC_PORT=${shared.port}`, '--env', `LIXPI_CODEX_EXEC_TOKEN=${shared.token}`] : []),
        '--entrypoint','/usr/local/bin/node',runtime.image,'/opt/agent-sandbox/src/codex-account-app.ts',instanceId ? 'participant':'account',
        ...(instanceId ? codexNativeSubagentArguments(runtime.nativeSubagents === true) : []),
        ...(runtime.relay ? [
            ...codexMcpArguments(shared ? `${SHARED_RELAY_DIRECTORY}/mcp/${instanceId}` : undefined),
            '--config', 'mcp_servers.lixpi.environment_id="workspace"',
            '--config', `mcp_servers.lixpi.cwd=${JSON.stringify(shared?.workspace ?? '/workspace')}`,
        ] : []),
    ]
}

export const startCodexAccountProcess = (
    socket: string,
    arguments_: string[],
) => new NativeJsonLinesProcess(
    spawn(
        '/usr/bin/docker',
        ['--host', `unix://${socket}`, ...arguments_],
        { env: { PATH: '/usr/bin:/bin' } },
    ),
)
