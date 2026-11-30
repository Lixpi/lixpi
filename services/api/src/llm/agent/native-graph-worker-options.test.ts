import {
    createAccount,
    createUser,
} from '@nats-io/nkeys'
import { authPolicy } from '@lixpi/nats-subject-registry/policy'
import { signApplicationRegistration } from '@lixpi/nats-subject-registry/registration'
import {
    describe,
    expect,
    it,
} from 'vitest'
import { activeNativeGraphWorkers } from './native-graph-worker-options.ts'

describe('native graph worker selection', () => {
    it('keeps the in-process graph as the default and requires signed enrollment for opt-in', () => {
        expect(activeNativeGraphWorkers({})).toEqual([])
        expect(activeNativeGraphWorkers({
            AGENT_NATIVE_GRAPH_WORKER_ENABLED: 'false',
            NATS_GRAPH_WORKER_ENROLLMENTS: 'ignored while disabled',
        })).toEqual([])
        expect(() => activeNativeGraphWorkers({
            AGENT_NATIVE_GRAPH_WORKER_ENABLED: 'true',
        })).toThrow('NATS_GRAPH_WORKER_ENROLLMENTS')
    })

    it('selects the enrolled ID and rejects mismatched keys or widened scopes', () => {
        const worker = {
            instanceId: 'graph-a',
            publicKey: createUser().getPublicKey(),
        }
        const signing = {
            ENVIRONMENT: 'local',
            MOCK_AUTH0: 'true',
            MOCK_AUTH0_DOMAIN: 'identity:3000',
            MOCK_AUTH0_JWKS_URI: 'http://identity:3000/.well-known/jwks.json',
            AUTH0_API_IDENTIFIER: 'proof',
            NATS_GRAPH_WORKER_ENROLLMENTS: JSON.stringify([worker]),
            ...Object.fromEntries(authPolicy.services.filter(role => role.required).map(role => [
                role.publicKeyEnv,
                createUser().getPublicKey(),
            ])),
        }
        const signed = signApplicationRegistration(signing, Buffer.from(createAccount().getSeed()).toString('utf8'), 1)
        const selected = {
            ...signing,
            AGENT_NATIVE_GRAPH_WORKER_ENABLED: 'true',
            NATS_APPLICATION_REGISTRATION: JSON.stringify(signed),
        }
        expect(activeNativeGraphWorkers(selected)).toEqual(['graph-a'])
        expect(() => activeNativeGraphWorkers({
            ...selected,
            NATS_GRAPH_WORKER_ENROLLMENTS: JSON.stringify([{
                ...worker,
                publicKey: createUser().getPublicKey(),
            }]),
        })).toThrow('does not match')
        const manifest = JSON.parse(Buffer.from(signed.payload, 'base64').toString('utf8'))
        manifest.services.find((entry: { userId: string }) => entry.userId === 'svc:graph-worker-graph-a').permissions.pub.allow.push('>')

        expect(() => activeNativeGraphWorkers({
            ...selected,
            NATS_APPLICATION_REGISTRATION: JSON.stringify({
                ...signed,
                payload: Buffer.from(JSON.stringify(manifest)).toString('base64'),
            }),
        })).toThrow('does not match')
    })
})
