import { createUser, fromPublic } from '@nats-io/nkeys'
import { describe, expect, it } from 'vitest'
import { NATS_SUBJECTS, conversationGraphScope } from '@lixpi/constants'
import { authPolicy, createPolicyArtifact } from './policy.ts'
import { applicationManifest, registrationEnvironment } from './registration.ts'

const fixture = (): Record<string, string> => ({
    ENVIRONMENT: 'local',
    MOCK_AUTH0: 'true',
    MOCK_AUTH0_DOMAIN: 'identity:3000',
    MOCK_AUTH0_JWKS_URI: 'http://identity:3000/.well-known/jwks.json',
    AUTH0_API_IDENTIFIER: 'test-audience',
    ...Object.fromEntries(authPolicy.services.map(service => [service.publicKeyEnv, createUser().getPublicKey()])),
})

describe('deployment registration signing', () => {
    it('grants graph subjects only to the API and individually enrolled execution runners', () => {
        const env = fixture()
        const runner = (runnerId: string, options: object = {}) => ({
            runnerId,
            publicKey: createUser().getPublicKey(),
            location: 'lixpi-hosted',
            profileIds: ['codex'],
            ...options,
        })
        const hosted = runner('hosted:zone-a@runner.v1', { capabilities: ['built-in-agent'] })
        const local = runner('native-local', {
            location: 'customer',
            customerId: 'local-owner',
            capabilities: ['built-in-agent', 'codex-customer-sign-in'],
        })
        const external = runner('native-customer', {
            location: 'customer',
            customerId: 'external-owner',
            capabilities: ['built-in-agent'],
        })
        const nativeOnly = runner('native-only')
        const baseline = applicationManifest(env, 1)
        const signed = applicationManifest({
            ...env,
            AGENT_NATIVE_SANDBOX_RUNNER_ID: local.runnerId,
            NATS_AGENT_RUNNER_ENROLLMENTS: JSON.stringify([hosted, local, external, nativeOnly]),
        }, 2)
        const first = conversationGraphScope(hosted.runnerId)
        const second = conversationGraphScope(local.runnerId)
        const serviceFor = (runnerId: string) => signed.services.find(service => service.userId === `svc:agent-runner:${Buffer.from(runnerId).toString('hex')}`)!
        const graphSubjects = (allow: string[] | undefined) => allow?.filter(subject => subject.startsWith('conversation.internal.graph.'))

        for (const [entry, scope] of [[hosted, first], [local, second]] as const) {
            const service = serviceFor(entry.runnerId)
            expect(graphSubjects(service.permissions.pub.allow)).toEqual([`${scope}.*.callback`, `${scope}.*.done`, `${scope}.*.exit`])
            expect(graphSubjects(service.permissions.sub.allow)).toEqual([`${scope}.dispatch`, `${scope}.*.response`, `${scope}.*.exit-ack`])
        }

        for (const entry of [external, nativeOnly]) {
            const service = serviceFor(entry.runnerId)
            expect(graphSubjects(service.permissions.pub.allow)).toEqual([])
            expect(graphSubjects(service.permissions.sub.allow)).toEqual([])
        }

        const api = signed.services.find(service => service.userId === 'svc:api')!
        expect(api.permissions.pub.allow?.slice(-4)).toEqual([
            `${first}.dispatch`, `${first}.*.response`, `${second}.dispatch`, `${second}.*.response`,
        ])
        expect(api.permissions.sub.allow?.slice(-4)).toEqual([
            `${first}.*.callback`, `${first}.*.done`, `${second}.*.callback`, `${second}.*.done`,
        ])
        expect(signed.services.find(service => service.userId === 'svc:file-conversion'))
            .toEqual(baseline.services.find(service => service.userId === 'svc:file-conversion'))
        expect(signed.browsers).toEqual(baseline.browsers)
        expect(() => applicationManifest({
            ...env,
            NATS_AGENT_RUNNER_ENROLLMENTS: JSON.stringify([{
                ...hosted,
                publicKey: env.NATS_API_NKEY_PUBLIC,
            }]),
        }, 2)).toThrow('already has a service registration')
        expect(() => applicationManifest({
            ...env,
            NATS_AGENT_RUNNER_ENROLLMENTS: JSON.stringify([hosted, {
                ...local,
                runnerId: hosted.runnerId,
            }]),
        }, 2)).toThrow('duplicate')

        const production = applicationManifest({
            ...env,
            AUTH0_DOMAIN: 'https://tenant.example.com',
            MOCK_AUTH0: 'false',
            ENVIRONMENT: 'production',
            AGENT_NATIVE_SANDBOX_RUNNER_ID: local.runnerId,
            NATS_AGENT_RUNNER_ENROLLMENTS: JSON.stringify([local]),
        }, 2)
        const customer = production.services.find(service => service.publicKey === local.publicKey)!
        expect(graphSubjects(customer.permissions.pub.allow)).toEqual([])
        expect(graphSubjects(customer.permissions.sub.allow)).toEqual([])
    })

    it('binds admission to the signed browser profile only for the coordinated release', () => {
        const env = fixture()
        expect(applicationManifest(env, 1).browsers[0].admission).toBeUndefined()
        const enabled = applicationManifest({
            ...env,
            ACCOUNT_ADMISSION_ENABLED: 'true',
            ACCOUNT_ADMISSION_STREAM: 'ACCOUNTS',
        }, 1)
        expect(enabled.browsers[0].admission).toEqual({
            subject: 'accounts.admission.check.v1',
            claim: 'https://lixpi.ai/admission',
            stream: 'ACCOUNTS',
        })
        expect(enabled.browsers[0].permissions).toEqual(applicationManifest(env, 1).browsers[0].permissions)
        expect(enabled.services.find(service => service.userId === 'svc:api')?.permissions.sub.allow).toContain('accounts.admission.check.v1')
        expect(() => applicationManifest({
            ...env,
            ACCOUNT_ADMISSION_ENABLED: 'yes',
        }, 1)).toThrow('ACCOUNT_ADMISSION_ENABLED')
        expect(enabled.browsers[0].permissions[0].pub.allow?.some(subject => subject.includes('admission'))).toBe(false)
    })
    it('signs both local identity providers so MOCK_AUTH0 switches login without a new registration', () => {
        const env = {
            ...fixture(),
            AUTH0_DOMAIN: 'https://tenant.example.com/',
        }
        const mock = applicationManifest(env, 1)
        expect(mock.browsers.map(browser => browser.issuer)).toEqual([
            'http://identity:3000/',
            'https://tenant.example.com/',
        ])
        expect(applicationManifest({
            ...env,
            MOCK_AUTH0: 'false',
        }, 1)).toEqual(mock)
        expect(applicationManifest({
            ...env,
            ENVIRONMENT: 'production',
            MOCK_AUTH0: 'false',
        }, 1).browsers.map(browser => browser.issuer)).toEqual(['https://tenant.example.com/'])
        expect(() => applicationManifest({
            ...fixture(),
            MOCK_AUTH0: 'false',
        }, 1)).toThrow('Browser registration requires issuer and audience')
    })
    it('signs application permissions and advances the version only when declarations change', () => {
        const env = fixture()
        const generated = registrationEnvironment(env)
        const envelope = JSON.parse(generated.NATS_APPLICATION_REGISTRATION)
        const payload = Buffer.from(envelope.payload, 'base64')
        expect(fromPublic(envelope.issuer).verify(payload, Buffer.from(envelope.signature, 'base64'))).toBe(true)
        expect(JSON.parse(payload.toString())).toEqual(applicationManifest(env, 1))
        expect(registrationEnvironment({
            ...env,
            ...generated,
        })).toEqual(generated)
        const changed = registrationEnvironment({
            ...env,
            ...generated,
            NATS_API_NKEY_PUBLIC: createUser().getPublicKey(),
        })
        expect(JSON.parse(Buffer.from(JSON.parse(changed.NATS_APPLICATION_REGISTRATION).payload, 'base64').toString()).version).toBe(2)
        expect(changed.NATS_REGISTRATION_AUTHORITY_SEED).toBe(generated.NATS_REGISTRATION_AUTHORITY_SEED)
    })

    it('keeps signed permissions and their version stable when only queue routing changes', () => {
        const env = fixture()
        const generated = registrationEnvironment(env)
        const contract = authPolicy.contracts.find(entry => entry.subject === NATS_SUBJECTS.WORKSPACE_SUBJECTS.SAVE_WORKSPACE_NAVIGATION)!
        const queue = contract.queue
        const digest = createPolicyArtifact().digest

        try {
            contract.queue = 'anotherNavigationQueue'
            expect(createPolicyArtifact().digest).not.toBe(digest)
            expect(registrationEnvironment({
                ...env,
                ...generated,
            })).toEqual(generated)
        } finally {
            contract.queue = queue
        }
    })

    it('rejects tampered previous declarations and missing required identities', () => {
        const env = fixture()
        const generated = registrationEnvironment(env)
        const envelope = JSON.parse(generated.NATS_APPLICATION_REGISTRATION)
        envelope.payload = Buffer.from('{}').toString('base64')
        expect(() => registrationEnvironment({
            ...env,
            ...generated,
            NATS_APPLICATION_REGISTRATION: JSON.stringify(envelope),
        })).toThrow('does not match')
        expect(() => applicationManifest({
            ...env,
            NATS_API_NKEY_PUBLIC: '',
        }, 1)).toThrow('NATS_API_NKEY_PUBLIC')
    })

    it('restricts worker admission decisions and invalidations to service identities', () => {
        const manifest = applicationManifest(fixture(), 1)

        for (const userId of ['svc:file-conversion', 'svc:character-fidelity']) {
            const permissions = manifest.services.find(service => service.userId === userId)!.permissions
            expect(permissions.pub.allow).toContain('accounts.admission.work.v1')
            expect(permissions.sub.allow).toContain('accounts.admission.changed.v1')
            expect(permissions.pub.allow).not.toContain('accounts.admission.changed.v1')
        }

        expect(manifest.services.find(service => service.userId === 'svc:api')!.permissions.sub.allow).toContain('accounts.admission.work.v1')

        for (const browser of manifest.browsers)
            expect(JSON.stringify(browser.permissions)).not.toContain('accounts.admission.')
    })

    it('limits raw browser identity interpolation and keeps missing directions denied', () => {
        const env = fixture()
        const extra = [{
            userId: 'custom',
            publicKey: createUser().getPublicKey(),
            account: 'AUTH',
            permissions: { pub: { allow: ['custom.events'] } },
        }]
        const manifest = applicationManifest({
            ...env,
            NATS_SERVICE_AUTH_REGISTRATIONS: JSON.stringify(extra),
        }, 1)
        expect(manifest.services.at(-1)?.permissions.sub).toEqual({ deny: ['>'] })
        expect(JSON.stringify(manifest.browsers)).toContain('{subjectToken}')
        expect(JSON.stringify(manifest.browsers)).not.toContain('{userIdToken}')
        expect(() => applicationManifest({
            ...env,
            ENVIRONMENT: 'production',
        }, 1)).toThrow('Local identity')
    })
})
