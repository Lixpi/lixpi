// Offline proof with a loopback issuer and inert claims. Never mount a real account.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import {
    mkdtemp,
    mkdir,
    symlink,
    stat,
    writeFile,
} from 'node:fs/promises'
import { createInterface } from 'node:readline'

const root = await mkdtemp('/tmp/codex-device-')
const home = `${root}/native`
const store = `${root}/persistent`
await mkdir(home, { mode: 0o700 })
await mkdir(store, { mode: 0o700 })
await symlink(`${store}/auth.json`, `${home}/auth.json`)
await writeFile(`${home}/environments.toml`, 'include_local = false\ndefault = "none"\n')
const part = (value:unknown) => Buffer.from(
    JSON.stringify(value),
).toString('base64url')
const id = [part({alg:'none'}),part({
    email:'fixture@example.test',
    'https://api.openai.com/auth':{
        chatgpt_account_id:'synthetic-account',
        chatgpt_plan_type:'pro',
    },
}),'fixture'].join('.')
const issuer = createServer((request, response) => {
    const body = request.url === '/api/accounts/deviceauth/usercode'
        ? {
            device_auth_id:'inert',
            user_code:'TEST-0000',
            interval:'0',
        }
        : request.url === '/api/accounts/deviceauth/token'
            ? {
                authorization_code:'inert',
                code_verifier:'inert',
                code_challenge:'inert',
            }
            : request.url === '/oauth/token'
                ? {
                    id_token:id,
                    access_token:'inert',
                    refresh_token:'inert',
                }
                : request.url?.split('?')[0]==='/api/codex/accounts/check'
                    ? {accounts:[{
                        id:'synthetic-account',
                        workspace_backend_origin:'https://chatgpt.com',
                        account_routing_override:'NO_CONSTRAINT',
                    }]}
                    : undefined
    response.writeHead(body?200:404, {'content-type':'application/json'})
    response.end(
        JSON.stringify(body),
    )
})
await new Promise<void>(
    resolve => issuer.listen(
        0,
        '127.0.0.1',
        resolve,
    ),
)
const address = issuer.address()
assert.ok(address && typeof address !== 'string')
const endpoint = `http://127.0.0.1:${address.port}`
const start = (profile:string) =>
    spawn(
        'codex',
        ['-c','cli_auth_credentials_store="file"','-c',`chatgpt_base_url="${endpoint}"`,'app-server'],
        {
            cwd:'/tmp',
            env:{
                PATH:process.env.PATH,
                HOME:root,
                CODEX_HOME:profile,
                CODEX_APP_SERVER_LOGIN_ISSUER:endpoint,
            },
            stdio:['pipe','pipe','ignore'],
        },
    )
let child = start(home)
const timeout = setTimeout(() => {
    child.kill()
    issuer.close()
    process.exit(1)
}, 25000)

try {
    let reader = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    const request = (
        id:number,
        method:string,
        params:object,
    ) =>
        child.stdin.write(`${JSON.stringify({
            id,
            method,
            params,
        })}\n`)
    const until = async (pred:(message:Record<string,any>)=>boolean) => {
        for (;;) {
            const row = await reader.next()

            if (row.done)
                throw new Error('The native test account process exited.')

            const message = JSON.parse(row.value)

            if (pred(message))
                return message
        }
    }
    const initialize = async () => {
        request(
            1,
            'initialize',
            {clientInfo:{
                name:'lixpi_test',
                version:'1',
            }},
        )
        assert.ok((await until(m => m.id === 1)).result)
        child.stdin.write('{"method":"initialized"}\n')
    }
    await initialize()
    request(
        2,
        'account/login/start',
        { type: 'chatgptDeviceCode' },
    )
    assert.equal((await until(m => m.id === 2)).result.type, 'chatgptDeviceCode')
    const completion = (await until(m => m.method === 'account/login/completed')).params
    assert.equal(
        completion.success,
        true,
        completion.error,
    )
    assert.ok((await stat(`${store}/auth.json`)).size)
    child.stdin.end()
    child.kill()
    const fresh = `${root}/another-home`
    await mkdir(fresh, { mode: 0o700 })
    await symlink(`${store}/auth.json`, `${fresh}/auth.json`)
    child = start(fresh)
    reader = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    await initialize()
    request(
        3,
        'account/read',
        { refreshToken: false },
    )
    const account = (await until(m => m.id === 3)).result.account
    assert.equal(account?.type, 'chatgpt')
    assert.equal(account?.planType, 'pro')
    process.stdout.write('Managed device sign-in persisted and a fresh native process recognized its synthetic Pro plan.\n')
} finally {
    clearTimeout(timeout)
    child.stdin.end()
    child.kill()
    issuer.close()
}
