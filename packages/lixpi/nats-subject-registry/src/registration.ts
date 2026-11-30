import { randomBytes } from 'node:crypto'
import {
    ACCOUNT_ADMISSION_CLAIM,
    conversationGraphScope,
    readNativeGraphWorkerEnrollments,
    ACCOUNT_ADMISSION_CHECK_SUBJECT,
    type NativeGraphWorkerEnrollment,
} from '@lixpi/constants'
import {
    createAccount,
    fromPublic,
    fromSeed,
} from '@nats-io/nkeys'
import {
    agentRunnerRegistration,
    readAgentRunnerEnrollments,
} from './agent-runner-enrollment.ts'
import { authPolicy } from './policy.ts'

type Permissions = {
    pub?: {
        allow?: readonly string[]
        deny?: readonly string[]
    }
    sub?: {
        allow?: readonly string[]
        deny?: readonly string[]
    }
    resp?: {
        max: number
        ttl: number
    }
}

type Environment = Record<string, string | undefined>

const permissionDirection = (direction: Permissions['pub']) => ({
    ...(direction?.allow?.length ? { allow: [...direction.allow] } : {}),
    ...(!direction?.allow?.length
        ? { deny: ['>'] }
        : direction.deny?.length
            ? { deny: [...direction.deny] }
            : {}),
})

const normalizePermissions = (permissions: Permissions) => ({
    pub: permissionDirection(permissions.pub),
    sub: permissionDirection(permissions.sub),
    ...(permissions.resp ? { resp: permissions.resp } : {}),
})

export const graphWorkerPermissions = (instanceId: string) => {
    const scope = conversationGraphScope(instanceId)

    return {
        pub: { allow: [`${scope}.*.callback`, `${scope}.*.done`, `${scope}.*.exit`] },
        sub: { allow: [`${scope}.dispatch`, `${scope}.*.response`, `${scope}.*.exit-ack`] },
    }
}

export const graphOwnerPermissions = (instanceId: string) => {
    const scope = conversationGraphScope(instanceId)

    return {
        pub: [`${scope}.dispatch`, `${scope}.*.response`],
        sub: [`${scope}.*.callback`, `${scope}.*.done`],
    }
}

const graphWorkerRegistration = ({
    instanceId,
    publicKey,
}: NativeGraphWorkerEnrollment) => {
    if (fromPublic(publicKey).getPublicKey() !== publicKey)
        throw new Error('Invalid graph worker public NKey')

    return {
        userId: `svc:graph-worker-${instanceId}`,
        publicKey,
        account: 'AUTH',
        permissions: graphWorkerPermissions(instanceId),
    }
}

export const applicationManifest = (
    env: Environment,
    version: number,
) => {
    if (
        !Number.isSafeInteger(version)
        || version < 1
    )
        throw new Error('Registration version must be a positive safe integer')

    const graphEnrollments = readNativeGraphWorkerEnrollments(env.NATS_GRAPH_WORKER_ENROLLMENTS)
    const graphWorkers = graphEnrollments.map(graphWorkerRegistration)
    const graphOwners = graphEnrollments.map(worker => graphOwnerPermissions(worker.instanceId))
    const services = authPolicy.services.flatMap(profile => {
        const publicKey = env[profile.publicKeyEnv]

        if (!publicKey) {
            if (profile.required)
                throw new Error(`Missing registration identity: ${profile.publicKeyEnv}`)

            return []
        }

        if (!fromPublic(publicKey).getPublicKey().startsWith('U'))
            throw new Error(`Service registration requires a public user key: ${profile.publicKeyEnv}`)

        const permissions = profile.name === 'API'
            && graphWorkers.length
            ? {
                ...profile.permissions,
                pub: {
                    ...profile.permissions.pub,
                    allow: [...profile.permissions.pub?.allow ?? [], ...graphOwners.flatMap(owner => owner.pub)],
                },
                sub: {
                    ...profile.permissions.sub,
                    allow: [...profile.permissions.sub?.allow ?? [], ...graphOwners.flatMap(owner => owner.sub)],
                },
            }
            : profile.permissions

        return [{
            userId: profile.userId,
            publicKey,
            account: profile.account,
            permissions: normalizePermissions(permissions),
        }]
    })
    const extra = JSON.parse(env.NATS_SERVICE_AUTH_REGISTRATIONS || '[]')

    if (!Array.isArray(extra))
        throw new Error('Additional registrations must be an array')

    for (const service of extra)
        services.push({
            ...service,
            permissions: normalizePermissions(service.permissions),
        })

    for (const enrollment of readAgentRunnerEnrollments(env.NATS_AGENT_RUNNER_ENROLLMENTS)) {
        const runner = agentRunnerRegistration(enrollment)

        if (services.some(service => service.publicKey === runner.publicKey || service.userId === runner.userId))
            throw new Error('Runner identity already has a service registration')

        services.push({
            ...runner,
            permissions: normalizePermissions(runner.permissions),
        })
    }

    for (const worker of graphWorkers) {
        if (services.some(service => service.publicKey === worker.publicKey || service.userId === worker.userId))
            throw new Error('Graph worker identity already has a service registration')

        services.push({
            ...worker,
            permissions: normalizePermissions(worker.permissions),
        })
    }

    const mock = env.MOCK_AUTH0 === 'true'
    const admissionEnabled = env.ACCOUNT_ADMISSION_ENABLED === 'true'

    if (
        admissionEnabled
        && !/^[A-Za-z0-9_-]{1,128}$/.test(env.ACCOUNT_ADMISSION_STREAM ?? '')
    )
        throw new Error('ACCOUNT_ADMISSION_STREAM is required when account admission is enabled')

    if (
        env.ACCOUNT_ADMISSION_ENABLED
        && !['true', 'false'].includes(env.ACCOUNT_ADMISSION_ENABLED)
    )
        throw new Error('ACCOUNT_ADMISSION_ENABLED must be true or false')

    if (
        mock
        && env.ENVIRONMENT !== 'local'
    )
        throw new Error('Local identity provider requires ENVIRONMENT=local')

    if (
        mock
        && (!env.MOCK_AUTH0_DOMAIN || !env.MOCK_AUTH0_JWKS_URI)
    )
        throw new Error('Local identity provider requires domain and JWKS URL')

    // A local registration signs LocalAuth0 and the real tenant together, so
    // MOCK_AUTH0 alone selects the active provider and flipping it never needs a new signature.
    const localIssuer = env.ENVIRONMENT === 'local'
        && env.MOCK_AUTH0_DOMAIN
        && env.MOCK_AUTH0_JWKS_URI
        ? [{
            issuer: `http://${env.MOCK_AUTH0_DOMAIN.replace(/\/+$/u, '')}/`,
            jwksUrl: env.MOCK_AUTH0_JWKS_URI,
            local: true,
        }]
        : []
    const tenant = env.AUTH0_DOMAIN?.replace(/\/+$/u, '')
    const tenantIssuer = tenant
        ? [{
            issuer: `${tenant}/`,
            jwksUrl: `${tenant}/.well-known/jwks.json`,
            local: false,
        }]
        : []
    const issuers = [
        ...localIssuer,
        ...tenantIssuer,
    ]

    if (
        !env.AUTH0_API_IDENTIFIER
        || !issuers.some(entry => entry.local === mock)
    )
        throw new Error('Browser registration requires issuer and audience')

    for (const entry of issuers)
        for (const address of [entry.issuer, entry.jwksUrl]) {
            const url = new URL(address)

            if (
                url.username
                || url.password
                || url.hash
                || (url.protocol !== 'https:' && !(entry.local && url.protocol === 'http:'))
            )
                throw new Error('Invalid browser verification URL')
        }

    const expand = (subject: string) => subject.replaceAll('{userIdToken}', '{subjectToken}').replaceAll('{userId}', '{subject}')
    const browserPermissions = normalizePermissions({
        pub: { allow: [...new Set([
            '_INBOX.{subjectToken}.>',
            ...authPolicy.browser.flatMap(p => p.pub?.allow ?? []).map(expand),
        ])] },
        sub: { allow: [...new Set([
            '_INBOX.{subjectToken}.>',
            ...authPolicy.browser.flatMap(p => p.sub?.allow ?? []).map(expand),
        ])] },
    })

    return {
        schema: 1,
        owner: 'lixpi',
        version,
        services,
        browsers: issuers.map(
            entry => ({
                issuer: entry.issuer,
                audience: env.AUTH0_API_IDENTIFIER,
                jwksUrl: entry.jwksUrl,
                account: 'AUTH',
                permissions: [browserPermissions],
                ...(admissionEnabled ? { admission: {
                    subject: ACCOUNT_ADMISSION_CHECK_SUBJECT,
                    claim: ACCOUNT_ADMISSION_CLAIM,
                    stream: env.ACCOUNT_ADMISSION_STREAM,
                } } : {}),
            }),
        ),
    }
}

export const signApplicationRegistration = (
    env: Environment,
    seed: string,
    version: number,
) => {
    const key = fromSeed(
        new TextEncoder().encode(seed),
    )

    try {
        if (!key.getPublicKey().startsWith('A'))
            throw new Error('Registration signing requires an account key')

        const payload = Buffer.from(
            JSON.stringify(
                applicationManifest(env, version),
            ),
        )

        return {
            issuer: key.getPublicKey(),
            payload: payload.toString('base64'),
            signature: Buffer.from(
                key.sign(payload),
            ).toString('base64'),
        }
    } finally {
        key.clear()
    }
}

// Called by deployment tooling. Its returned signing seed must never enter serving containers.
export const registrationEnvironment = (env: Environment): Record<string, string> => {
    const key = env.NATS_REGISTRATION_AUTHORITY_SEED
        ? fromSeed(
            new TextEncoder().encode(env.NATS_REGISTRATION_AUTHORITY_SEED),
        )
        : createAccount()

    try {
        const seed = new TextDecoder().decode(
            key.getSeed(),
        )
        const previous = env.NATS_APPLICATION_REGISTRATION ? JSON.parse(env.NATS_APPLICATION_REGISTRATION) : undefined
        let version = 1

        if (previous) {
            const payload = Buffer.from(previous.payload, 'base64')

            if (
                previous.issuer !== key.getPublicKey()
                || !key.verify(
                    payload,
                    Buffer.from(previous.signature, 'base64'),
                )
            )
                throw new Error('Existing registration does not match its authority')

            const manifest = JSON.parse(
                payload.toString(),
            )
            version = manifest.version

            if (JSON.stringify(
                applicationManifest(env, version),
            ) !== payload.toString())
                version++
        }

        const signed = signApplicationRegistration(
            env,
            seed,
            version,
        )
        const accounts = [
            ...new Set(
                applicationManifest(env, version)
                    .services.map(service => service.account)
                    .concat('AUTH'),
            ),
        ]

        return {
            NATS_REGISTRATION_AUTHORITY_SEED: seed,
            NATS_REGISTRATION_AUTHORITIES: JSON.stringify([{
                publicKey: signed.issuer,
                owner: 'lixpi',
                accounts,
            }]),
            NATS_REGISTRATION_PASSWORD: env.NATS_REGISTRATION_PASSWORD || randomBytes(32).toString('hex'),
            NATS_APPLICATION_REGISTRATION: JSON.stringify(signed),
        }
    } finally {
        key.clear()
    }
}
