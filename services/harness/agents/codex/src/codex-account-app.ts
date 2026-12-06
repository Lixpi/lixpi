import { spawn } from 'node:child_process'
import {
    chmodSync,
    lstatSync,
    mkdirSync,
    readlinkSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

const [mode, ...options] = process.argv.slice(2)

if (
    mode !== 'account'
    && mode !== 'participant'
)
    throw new Error('Invalid Codex account process.')

const home = '/home/agent'
const codexHome = join(home, '.codex')
const credentialDirectory = '/var/lib/lixpi-codex-account'
const port = Number(process.env.LIXPI_CODEX_EXEC_PORT ?? 38461)
const token = process.env.LIXPI_CODEX_EXEC_TOKEN

if (
    !Number.isSafeInteger(port)
    || port < 1
    || port > 65_535
    || (token !== undefined && !/^[a-f0-9]{64}$/u.test(token))
)
    throw new Error('Invalid Codex execution endpoint.')

for (const dir of [home, codexHome, credentialDirectory]) {
    mkdirSync(
        dir,
        {
            recursive:true,
            mode:0o700,
        },
    )
    const info = lstatSync(dir)

    if (
        !info.isDirectory()
        || info.uid !== process.getuid!()
    )
        throw new Error('Unexpected Codex account directory.')

    chmodSync(dir, 0o700)
}

const link = join(codexHome, 'auth.json')
const credential = join(credentialDirectory, 'auth.json')

try {
    symlinkSync(credential, link)
} catch (error) {
    if (
        (error as NodeJS.ErrnoException).code !== 'EEXIST'
        || readlinkSync(link) !== credential
    )
        throw error
}

// Only the trusted app-server sees this home. Every model execution environment
// lives in the separate participant container, which has no account or transcript volume.
const environments = mode === 'account' ? 'include_local = false\ndefault = "none"\n' :
    `include_local = false\ndefault = "workspace"\n[[environments]]\nid = "workspace"\nurl = "ws://127.0.0.1:${port}"\n${token ? `auth_bearer_token = "${token}"\n` : ''}`
writeFileSync(
    join(codexHome, 'environments.toml'),
    environments,
    { mode: 0o600 },
)
const child = spawn(
    'codex',
    ['-c','cli_auth_credentials_store="file"',...options,'app-server'],
    {
        cwd:'/tmp',
        env: {
            PATH:'/usr/local/bin:/usr/bin:/bin',
            HOME:home,
            CODEX_HOME:codexHome,
        },
        stdio:'inherit',
    },
)

for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.on(signal, () => child.kill(signal))

child.once('error', () => void (process.exitCode = 1))
child.once('exit', code => void (process.exitCode = code ?? 1))
