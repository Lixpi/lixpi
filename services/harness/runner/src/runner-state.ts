import {
    open,
    readFile,
    rename,
} from 'node:fs/promises'
import { join } from 'node:path'
import {
    type TerminalLease,
    type TerminalState,
} from './native/runner-direct-terminals.ts'
import {
    type RunnerBinding,
    type RunnerInventory,
    type RunnerInstance,
    type RunnerTarget,
} from './runner-protocol.ts'
import {
    type SandboxContainerSpec,
} from './sandbox/sandbox-container-spec.ts'
import {
    type SandboxGrant,
    type SandboxInstance,
} from './sandbox/sandbox-types.ts'

export type RunnerLease = {
    sharedNative?: true
    sharedWorkload?: import('./native/shared-native-environments.ts').SharedNativeLocator
    target: RunnerTarget
    launchRequestId: string
    profileId: string
    harness: SandboxInstance['harness']
    authMode: SandboxInstance['authMode']
    billingPrincipalId: string
    parentInstanceId?: string
    requestHash: string
    profileHash: string
    credentialIdentity?: string
    sandboxUser?: string
    profileScope?: string
    mcpRelay?: boolean
    nativeSubagents?: true
    restartEpoch?: number
    restartContainerId?: string
    restartPendingStop?: true
    restartInterrupt?: true
    restartQuiesced?: true
    privateTools?: boolean
    privateToolOperations?: string[]
    grants: SandboxGrant[]
    grantSources: string[]
    volumes: SandboxContainerSpec['volumes']
    leaseExpiresAt: number
    launchExpiresAt?: number
    phase: 'reserved' | 'starting' | 'bound' | 'suspended' | 'stopping' | 'stopped'
    binding?: RunnerBinding
    nativePreparationFailure?: RunnerInstance['nativePreparationFailure']
    clearState?: boolean
}

export type RunnerCancellation = {
    target: RunnerTarget
    launchRequestId: string
    launchExpiresAt: number
    prelaunch: true
}

export type RunnerStateRecord = RunnerLease | RunnerCancellation

export type RunnerState = {
    load: () => Promise<RunnerStateRecord[]>
    save: (leases: RunnerStateRecord[]) => Promise<void>
}

const stateMissing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT'

export class FileRunnerState implements RunnerState, TerminalState {
    reserveNativeSignal = async (
        instanceId: string,
        intentSeq: number,
    ): Promise<boolean> => {
        if (
            !/^sbx-[a-f0-9]{32}$/.test(instanceId)
            || !Number.isSafeInteger(intentSeq)
            || intentSeq < 1
        )
            throw new Error('The native signal scope is invalid.')

        try {
            const handle = await open(
                join(this.directory, `signal-${instanceId}-${intentSeq}`),
                'wx',
                0o600,
            )
            await handle.close()
        } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === 'EEXIST')
                return false

            throw error
        }

        const directory = await open(this.directory, 'r')

        try {
            await directory.sync()
        } finally {
            await directory.close()
        }

        return true
    }
    constructor(private readonly directory: string) {}

    load = async (): Promise<RunnerStateRecord[]> => {
        const file = join(this.directory, 'leases.json')

        try {
            const data = JSON.parse(await readFile(file, 'utf8'))

            if (
                data.version !== 1
                || !Array.isArray(data.leases)
            )
                throw new Error('Runner lease file is invalid.')

            return data.leases
        } catch (error) {
            if (stateMissing(error))
                return []

            throw error
        }
    }

    loadTerminals = async (): Promise<TerminalLease[]> => {
        try {
            const data = JSON.parse(await readFile(
                join(this.directory, 'direct-terminals.json'),
                'utf8',
            ))

            if (
                data.version !== 1
                || !Array.isArray(data.leases)
            )
                throw new Error('Runner terminal lease file is invalid.')

            return data.leases
        } catch (error) {
            if (stateMissing(error))
                return []

            throw error
        }
    }

    saveTerminals = async (leases: TerminalLease[]): Promise<void> =>
        this.saveFile(
            'direct-terminals.json',
            {
                version: 1,
                leases,
            },
        )

    private saveFile = async (
        fileName: string,
        data: unknown,
    ): Promise<void> => {
        const file = join(this.directory, fileName)
        const temporary = `${file}.pending`
        const handle = await open(
            temporary,
            'w',
            0o600,
        )

        try {
            await handle.writeFile(
                JSON.stringify(data),
            )
            await handle.sync()
        } finally {
            await handle.close()
        }

        await rename(temporary, file)

        const directory = await open(this.directory, 'r')

        try {
            await directory.sync()
        } finally {
            await directory.close()
        }
    }

    save = async (leases: RunnerStateRecord[]): Promise<void> =>
        this.saveFile(
            'leases.json',
            {
                version: 1,
                leases,
            },
        )

    saveStatus = async (status: RunnerInventory): Promise<void> => this.saveFile('status.json', status)
}
