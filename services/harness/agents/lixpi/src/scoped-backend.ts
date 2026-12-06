import {
    type BackendProtocolV2,
    type FileInfo,
    type GrepMatch,
} from 'deepagents'
import { safePath } from './scoped-path.ts'
import {
    type AgentScopedBackendPorts,
} from './wire.ts'

// Every port is already bound to one accepted conversation and account scope.
// Paths are virtual identifiers and never reach a host filesystem or URL client.
export class AgentScopedBackend implements BackendProtocolV2 {
    constructor(private readonly ports: AgentScopedBackendPorts) {}

    async ls(path: string) {
        if (!safePath(path, true))
            return { error: 'Path is outside this conversation.' }

        await this.ports.assertCurrent()
        const prefix = path.endsWith('/') ? path : `${path}/`
        const files = await this.ports.list()
        const children = new Map<string, FileInfo>()

        for (const file of files) {
            if (
                !safePath(file.path)
                || !file.path.startsWith(prefix)
            )
                continue

            const remainder = file.path.slice(prefix.length)
            const segment = remainder.split('/')[0]
            const directory = remainder.includes('/')
            const childPath = `${prefix}${segment}${directory ? '/' : ''}`
            children.set(
                childPath,
                {
                    path: childPath,
                    is_dir: directory,
                    ...(directory ? {} : {
                        size: file.size,
                        modified_at: file.updatedAt,
                    }),
                },
            )
        }

        return { files: [...children.values()].slice(0, 256) }
    }

    async read(
        path: string,
        offset = 0,
        limit = 200,
    ) {
        if (
            !Number.isSafeInteger(offset)
            || offset < 0
            || !Number.isSafeInteger(limit)
            || limit < 1
        )
            return { error: 'Read pagination requires a nonnegative integer offset and a positive integer limit.' }

        const result = await this.readRaw(path)

        if (
            result.error
            || !result.data
        )
            return { error: result.error ?? 'File is unavailable.' }

        const lines = result.data.content.split('\n')
        const pageLimit = Math.min(limit, 500)
        const content = lines
            .slice(offset, offset + pageLimit)
            .join('\n')
            .slice(0, 64_000)

        return {
            content,
            mimeType: 'text/plain',
            totalLines: lines.length,
            startLine: offset + 1,
            endLine: Math.min(lines.length, offset + pageLimit),
            ...(offset + pageLimit < lines.length ? { nextOffset: offset + pageLimit } : {}),
        }
    }

    async readRaw(path: string) {
        if (!safePath(path))
            return { error: 'Path is outside this conversation.' }

        await this.ports.assertCurrent()
        const file = await this.ports.read(path)

        if (!file)
            return { error: 'File is unavailable.' }

        if (file.content.length > 256_000)
            return { error: 'File exceeds the scratch content limit.' }

        return { data: {
            content: file.content,
            mimeType: 'text/plain',
            created_at: file.updatedAt,
            modified_at: file.updatedAt,
        } }
    }

    async write(
        path: string,
        content: string,
    ) {
        if (
            !safePath(path)
            || !path.startsWith('/scratch/')
        )
            return { error: 'Only conversation scratch files are writable.' }

        if (content.length > 256_000)
            return { error: 'File exceeds the scratch content limit.' }

        await this.ports.assertCurrent()
        const previous = await this.ports.read(path)
        await this.ports.write(
            path,
            content,
            previous?.revision ?? 0,
        )

        return {
            path,
            filesUpdate: null,
        }
    }

    async edit(
        path: string,
        oldString: string,
        newString: string,
        replaceAll = false,
    ) {
        if (
            !safePath(path)
            || !path.startsWith('/scratch/')
            || !oldString
        )
            return { error: 'Only conversation scratch files are editable with a nonempty match.' }

        await this.ports.assertCurrent()
        const file = await this.ports.read(path)

        if (!file)
            return { error: 'File is unavailable.' }

        const occurrences = file.content.split(oldString).length - 1

        if (
            occurrences === 0
            || (occurrences > 1 && !replaceAll)
        )
            return { error: 'The match is absent or ambiguous.' }

        const content = replaceAll ? file.content.replaceAll(oldString, newString) : file.content.replace(oldString, newString)

        if (content.length > 256_000)
            return { error: 'File exceeds the scratch content limit.' }

        await this.ports.write(
            path,
            content,
            file.revision,
        )

        return {
            path,
            occurrences,
            filesUpdate: null,
        }
    }

    async glob(
        pattern: string,
        path = '/',
    ) {
        if (
            !safePath(path, true)
            || pattern.length > 160
            || /[^a-zA-Z0-9_.*?/-]/u.test(pattern)
            || pattern.includes('..')
        )
            return { error: 'Search pattern is invalid.' }

        await this.ports.assertCurrent()
        const prefix = path.endsWith('/') ? path : `${path}/`
        const matcher = new RegExp(
            `^${pattern
                .split('**').map(
                part =>
                        part
                            .split('*').map(segment => segment.replace(/[.+^${}()|[\]\\]/gu, '\\$&').replaceAll('?', '[^/]'))
                            .join('[^/]*'),
            )
                .join('.*')}$`,
            'u',
        )
        const files = (await this.ports.list()).filter(
            file => safePath(file.path) && file.path.startsWith(prefix) && matcher.test(
                file.path.slice(prefix.length),
            ),
        )

        return {
            files: files.slice(0, 256).map(
                file => ({
                    path: file.path,
                    is_dir: false,
                    size: file.size,
                    modified_at: file.updatedAt,
                }),
            ),
            truncated: files.length > 256,
        }
    }

    async grep(
        pattern: string,
        path: string | null = '/',
        glob: string | null = '**',
        maxCount: number | null = 100,
    ) {
        if (
            !pattern
            || pattern.length > 2000
            || maxCount === null
            || !Number.isSafeInteger(maxCount)
            || maxCount < 1
            || maxCount > 1000
        )
            return { error: 'Search bounds are invalid.' }

        const found = await this.glob(glob ?? '**', path ?? '/')

        if (found.error)
            return { error: found.error }

        const matches: GrepMatch[] = []

        for (const file of found.files ?? []) {
            const result = await this.readRaw(file.path)
            const lines = result.data?.content.split('\n') ?? []

            for (const [index, text] of lines.entries()) {
                if (text.includes(pattern))
                    matches.push({
                        path: file.path,
                        line: index + 1,
                        text: text.slice(0, 4000),
                    })

                if (matches.length >= maxCount)
                    return {
                        matches,
                        truncated: true,
                    }
            }
        }

        return {
            matches,
            truncated: found.truncated,
        }
    }
}
