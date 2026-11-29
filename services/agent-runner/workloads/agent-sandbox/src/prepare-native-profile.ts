import { randomBytes } from 'node:crypto'
import {
    closeSync,
    fsyncSync,
    lstatSync,
    mkdirSync,
    openSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
    errorCode,
    homeDirectory,
    linkPrivateEntry,
    privateProfileDirectories,
    privateProfileEntries,
} from './account-profile-storage.ts'

const verifyOwner = (
    path: string,
    uid: number,
): void => {
    const info = lstatSync(path)

    if (
        !info.isDirectory()
        || info.uid !== uid
        || info.gid !== uid
        || (info.mode & 0o777) !== 0o700
    )
        throw new Error('Invalid private Claude directory')
}

export const prepareNativeProfile = (profile: string): void => {
    const uid = process.getuid?.()

    if (
        uid === undefined
        || uid < 100_000
        || process.getgid?.() !== uid
    )
        throw new Error('Claude must run under its allocated account')

    process.umask(0o077)
    verifyOwner(profile, uid)

    const privateConfig = join(homeDirectory, '.claude')
    mkdirSync(
        privateConfig,
        {
            recursive: true,
            mode: 0o700,
        },
    )
    verifyOwner(privateConfig, uid)

    for (const name of privateProfileEntries)
        linkPrivateEntry(profile, name)

    for (const name of privateProfileDirectories) {
        const path = join(privateConfig, name)
        mkdirSync(
            path,
            {
                recursive: true,
                mode: 0o700,
            },
        )
        verifyOwner(path, uid)
    }

    for (const name of ['.claude.json', 'settings.json']) {
        const path = join(privateConfig, name)

        try {
            writeFileSync(
                path,
                '{}\n',
                {
                    flag: 'wx',
                    mode: 0o600,
                },
            )
        } catch (error) {
            if (errorCode(error) !== 'EEXIST')
                throw error

            const info = lstatSync(path)

            if (
                !info.isFile()
                || info.uid !== uid
                || (info.mode & 0o077) !== 0
            )
                throw new Error('Invalid private Claude settings')
        }
    }

    // Confirm the vendor can replace its own files, without opening any of them.
    const probe = join(profile, `.lixpi-storage-${randomBytes(16).toString('hex')}`)
    const fd = openSync(
        probe,
        'wx',
        0o600,
    )

    try {
        writeFileSync(
            fd,
            Buffer.alloc(16_384),
        )
        fsyncSync(fd)
    } finally {
        closeSync(fd)
        unlinkSync(probe)
    }
}
