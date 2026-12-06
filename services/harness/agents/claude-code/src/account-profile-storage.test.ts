import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
    chmodSync,
    lstatSync,
    mkdtempSync,
    readlinkSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
    allocateProfile,
    ClaudeProfileNotAllocated,
    existingProfile,
    prepareProfileRoot,
} from './account-profile-storage.ts'

test(
    'distinguishes never allocated from damaged storage',
    { skip: process.getuid?.() !== 0 },
    t => {
        const root = mkdtempSync(join(tmpdir(), 'lixpi-slot-test-'))
        const scope = 'd'.repeat(64)
        t.after(() => rmSync(root, {
            recursive: true,
            force: true,
        }))
        chmodSync(root, 0o755)
        assert.throws(() => existingProfile(root, scope), ClaudeProfileNotAllocated)

        prepareProfileRoot(root)
        assert.throws(() => existingProfile(root, scope), ClaudeProfileNotAllocated)

        const profile = allocateProfile(root, scope)
        assert.deepEqual(existingProfile(root, scope), profile)
        rmSync(profile.path, { recursive: true })
        assert.throws(() => existingProfile(root, scope), { code: 'ENOENT' })
    },
)

test(
    'same scope reuses its profile, and another UID cannot list or enter it',
    { skip: process.getuid?.() !== 0 },
    (t) => {
        const root = mkdtempSync(join(
            tmpdir(),
            'lixpi-slot-test-',
        ))
        t.after(() => rmSync(
            root,
            {
                recursive: true,
                force: true,
            },
        ))
        prepareProfileRoot(root)

        const account = 'a'.repeat(64)
        const first = allocateProfile(
            root,
            account,
        )
        assert.deepEqual(
            allocateProfile(
                root,
                account,
            ),
            first,
        )
        assert.throws(
            () => allocateProfile(
                root,
                `${account.slice(0, 63)}b`,
            ),
            /UID collision/,
        )

        const other = allocateProfile(
            root,
            'b'.repeat(64),
        )
        assert.notEqual(
            first.uid,
            other.uid,
        )
        assert.notEqual(
            first.path,
            other.path,
        )
        assert.equal(
            lstatSync(first.path).mode & 0o777,
            0o700,
        )
        assert.equal(
            lstatSync(first.path).uid,
            first.uid,
        )
        assert.equal(
            readlinkSync(join(
                first.path,
                '.claude.json',
            )),
            '/home/claude/.claude/.claude.json',
        )
        assert.equal(
            readlinkSync(join(
                first.path,
                'projects',
            )),
            '/home/claude/.claude/projects',
        )

        const mark = 'synthetic-proof'
        const newMarker = spawnSync(
            'sh',
            ['-c', 'umask 077; printf "%s" "$2" > "$1/marker"', 'sh', first.path, mark],
            {
                uid: first.uid,
                gid: first.uid,
            },
        )
        assert.equal(
            newMarker.status,
            0,
            newMarker.stderr.toString(),
        )
        const own = spawnSync(
            'sh',
            ['-c', 'test "$(sed -n 1p "$1/marker")" = "$2"', 'sh', first.path, mark],
            {
                uid: first.uid,
                gid: first.uid,
            },
        )
        assert.equal(
            own.status,
            0,
        )
        const peer = spawnSync(
            'sh',
            ['-c', 'test ! -r "$1/marker" && test ! -x "$1" && test ! -r "$2"', 'sh', first.path, join(root, 'profiles')],
            {
                uid: other.uid,
                gid: other.uid,
            },
        )
        assert.equal(
            peer.status,
            0,
        )

        writeFileSync(
            join(
                root,
                'allocations',
                String(first.uid),
            ),
            '{"scope":"malformed"}',
        )
        assert.throws(
            () => allocateProfile(
                root,
                account,
            ),
            /UID collision/,
        )
    },
)
