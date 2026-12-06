const [, , requestedUid, requestedGid, program, ...args] = process.argv
const uid = Number(requestedUid)
const gid = Number(requestedGid)

if (
    !Number.isInteger(uid)
    || uid < 100_000
    || uid > 2_147_483_647
    || !Number.isInteger(gid)
    || gid < 100_000
    || gid > 2_147_483_647
    || !program?.startsWith('/')
    || !process.setgroups
    || !process.setgid
    || !process.setuid
    || !process.execve
)
    process.exit(1)

process.umask(0o077)
process.setgroups([])
process.setgid(gid)
process.setuid(uid)
process.execve(
    program,
    [program, ...args],
    process.env,
)
