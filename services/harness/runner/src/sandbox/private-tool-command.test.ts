import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { agentPrivateSandboxOperation } from '@lixpi/constants'
import { privateToolCommand } from './private-tool-command.ts'

const run = (directory: string, command: string[], input?: Buffer) => new Promise<string>((resolve, reject) => {
    const child = execFile('/bin/sh', command, {
        cwd: directory,
        timeout: 3000,
    }, (error, stdout) => {
        if (error)
            reject(error)
        else
            resolve(stdout)
    })
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(input)
})

describe('private sandbox command framing', () => {
    it('runs the approved script against the pasted bytes, keeping pasted shell syntax as text', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'lixpi-script-'))

        try {
            const input = 'pasted π\n$(printf unexpected)\n'
            const script = "sed 's/pasted/edited/' input.txt"
            const command = privateToolCommand({
                kind: 'script',
                script,
                input,
            })

            expect(command.command).not.toContain(script)
            expect(command.command).not.toContain(input)
            expect(await run(directory, command.command, command.input)).toBe('edited π\n$(printf unexpected)\n')
            expect(await readFile(join(directory, 'input.txt'), 'utf8')).toBe(input)
            await expect(run(directory, command.command, command.input?.subarray(0, -1))).rejects.toThrow()
        } finally {
            await rm(directory, {
                recursive: true,
                force: true,
            })
        }
    })

    it('writes exact bytes and preserves an earlier file when the replacement is truncated', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'lixpi-write-'))

        try {
            const command = privateToolCommand({
                kind: 'write',
                name: 'notes.txt',
                text: 'write π',
            })
            await run(directory, command.command, command.input)
            expect(await readFile(join(directory, 'notes.txt'), 'utf8')).toBe('write π')
            const replacement = privateToolCommand({
                kind: 'write',
                name: 'notes.txt',
                text: 'changed',
            })

            await expect(run(directory, replacement.command, replacement.input?.subarray(0, -1))).rejects.toThrow()
            expect(await readFile(join(directory, 'notes.txt'), 'utf8')).toBe('write π')
        } finally {
            await rm(directory, {
                recursive: true,
                force: true,
            })
        }
    })

    it('admits bounded leaves and exact typed operations', () => {
        expect(agentPrivateSandboxOperation({
            kind: 'write',
            name: '../other',
            text: 'text',
        })).toBeUndefined()
        expect(agentPrivateSandboxOperation({
            kind: 'script',
            script: 'wc -w',
            input: '',
            mount: '/host',
        })).toBeUndefined()
        expect(agentPrivateSandboxOperation({
            kind: 'write',
            name: 'ok.txt',
            text: 'π'.repeat(16_385),
        })).toBeUndefined()
        expect(agentPrivateSandboxOperation({
            kind: 'write',
            name: 'ok.txt',
            text: 'π',
        })).toEqual({
            kind: 'write',
            name: 'ok.txt',
            text: 'π',
        })
    })
})

