import {
    readFile,
    readlink,
} from 'node:fs/promises'

export type LocalGraphProcess = {
    bootId: string
    pidNamespace: string
    pid: number
    startTick: string
}

const stat = async (pid: number): Promise<{
    state: string
    startTick: string
} | undefined> => {
    const payload = await readFile(`/proc/${pid}/stat`, 'utf8')
    const afterCommand = payload.slice(payload.lastIndexOf(')') + 2).split(' ')
    const state = afterCommand[0]
    const startTick = afterCommand[19]

    return state
        && startTick
        ? {
            state,
            startTick,
        }
        : undefined
}

const origin = async (): Promise<Pick<LocalGraphProcess, 'bootId' | 'pidNamespace'>> => {
    const [bootId, pidNamespace] = await Promise.all([
        readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
        readlink('/proc/self/ns/pid'),
    ])

    return {
        bootId: bootId.trim(),
        pidNamespace,
    }
}

export const localGraphProcess = async (pid = process.pid): Promise<LocalGraphProcess | undefined> => {
    try {
        const processStat = await stat(pid)

        return processStat ? {
            ...await origin(),
            pid,
            startTick: processStat.startTick,
        } : undefined
    } catch {
        return undefined
    }
}

export const localGraphProcessExited = async (assigned: LocalGraphProcess): Promise<boolean> => {
    try {
        const current = await origin()

        if (
            current.bootId !== assigned.bootId
            || current.pidNamespace !== assigned.pidNamespace
        )
            return false
    } catch {
        return false
    }

    try {
        const processStat = await stat(assigned.pid)

        return processStat !== undefined && (processStat.startTick !== assigned.startTick || processStat.state === 'Z' || processStat.state === 'X')
    } catch (error) {
        return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
    }
}
