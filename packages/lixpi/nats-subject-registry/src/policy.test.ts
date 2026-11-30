import { createHash } from 'node:crypto'
import {
    describe,
    expect,
    it,
} from 'vitest'
import { builtInPermissions } from './service-permissions.ts'
import { NATS_SUBJECTS } from '@lixpi/constants'
import {
    authPolicy,
    createPolicyArtifact,
    serializePolicyArtifact,
} from './policy.ts'

describe('application permission declarations', () => {
    it('limits conversation dispatch to the API worker identity', () => {
        const subjects = NATS_SUBJECTS.CONVERSATION_SUBJECTS

        for (const subject of [subjects.DISPATCH, subjects.OPERATION_COMPLETED]) {
            expect(builtInPermissions.API.pub.allow).toContain(subject)
            expect(builtInPermissions.API.sub.allow).toContain(subject)

            for (const [name, permissions] of Object.entries(builtInPermissions)) {
                if (name === 'API')
                    continue

                expect(permissions.pub.allow).not.toContain(subject)
                expect(permissions.sub.allow).not.toContain(subject)
            }
        }
    })

    it('limits the native model worker to the internal inference exchange', () => {
        const {
            NATIVE_MODEL_INVOKE,
            NATIVE_MODEL_CANCEL,
            NATIVE_MODEL_REPLY,
        } = NATS_SUBJECTS.CONVERSATION_SUBJECTS
        const worker = authPolicy.services.find(service => service.name === 'AGENT_WORKER')
        expect(worker).toMatchObject({
            userId: 'svc:agent-worker',
            required: false,
            permissions: {
                pub: { allow: [`${NATIVE_MODEL_REPLY}.*`] },
                sub: { allow: [NATIVE_MODEL_INVOKE, NATIVE_MODEL_CANCEL] },
            },
        })
        expect(builtInPermissions.API.pub.allow).toEqual(expect.arrayContaining([NATIVE_MODEL_INVOKE, NATIVE_MODEL_CANCEL]))
        expect(builtInPermissions.API.sub.allow).toContain(`${NATIVE_MODEL_REPLY}.*`)
        const browserSubjects = authPolicy.browser.flatMap(policy => [...(policy.pub?.allow ?? []), ...(policy.sub?.allow ?? [])])
        expect(browserSubjects.some(subject => subject.startsWith('conversation.internal.model.'))).toBe(false)
    })

    it('exports deterministic complete policy with a verifiable digest', () => {
        const artifact = JSON.parse(serializePolicyArtifact())
        expect(serializePolicyArtifact()).toBe(serializePolicyArtifact())
        expect(artifact.digest).toBe(createHash('sha256').update(JSON.stringify(artifact.policy)).digest('hex'))
        expect(Object.fromEntries(artifact.policy.services.map(service => [service.name, service.permissions]))).toEqual(builtInPermissions)
        expect(artifact.policy).not.toHaveProperty('subjects')
        expect(artifact.policy).not.toHaveProperty('workerPermissions')
    })

    it('changes the digest for service and browser permission changes', () => {
        const baseline = createPolicyArtifact().digest
        const serviceChange = structuredClone(authPolicy)
        serviceChange.services[0].permissions.pub.allow.push('changed.service.permission')
        expect(createPolicyArtifact(serviceChange).digest).not.toBe(baseline)
        const browserChange = structuredClone(authPolicy)
        browserChange.browser.push({ pub: { allow: ['changed.browser.permission'] } })
        expect(createPolicyArtifact(browserChange).digest).not.toBe(baseline)
    })

    it('excludes transport worker grants from browsers', () => {
        expect(authPolicy.browser.flatMap(policy => [...(policy.pub?.allow ?? []), ...(policy.sub?.allow ?? [])])
            .some(subject => subject.startsWith('$TRANSPORT.'))).toBe(false)
    })

    it('restricts metering and its durable outbox to the API service', () => {
        expect(builtInPermissions.API.pub.allow).toContain('provider-usage.outbox')
        expect(builtInPermissions.API.pub.allow).toContain('metrics.provider.request.complete')
        const browserSubjects = authPolicy.browser.flatMap(policy => [...(policy.pub?.allow ?? []), ...(policy.sub?.allow ?? [])])
        expect(browserSubjects.some(subject => subject.startsWith('metrics.') || subject.startsWith('provider-usage.'))).toBe(false)
    })
})
