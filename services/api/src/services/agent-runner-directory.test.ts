import { describe, expect, it, vi } from 'vitest'
import { createUser } from '@nats-io/nkeys'
import { AgentRunnerDirectory, eligibleRunnerAdvertisement } from './agent-runner-directory.ts'

const enrollment = {
    runnerId:'host-1',
    publicKey: createUser().getPublicKey(),
    location:'customer' as const,
    customerId:'tenant-1',
    profileIds:['claude'],
}
const inventory = {
    runnerId:'host-1',
    location:'customer',
    profiles:[{
        profileId:'claude',
        harness:'claude-code',
        owner:'customer',
    }],
    capacity:2,
    freeSlots:1,
    activeInstances:1,
    accepting:true,
}

describe('runner directory', () => {
    it('publishes only logical file metadata from customer profiles', () => {
        const resource = {
            resourceId: 'project',
            revision: 'v1',
            label: 'Project',
            accessModes: ['read-only'],
        }
        const profile = {
            ...inventory.profiles[0],
            owner: 'lixpi',
            fileResources: [{
                ...resource,
                hostPath: '/private/source',
                containerPath: '/workspace/source',
            }],
        }

        expect(eligibleRunnerAdvertisement(enrollment, {
            ...inventory,
            profiles: [profile],
        })?.profiles[0].fileResources).toEqual([resource])
        expect(eligibleRunnerAdvertisement({
            ...enrollment,
            location: 'lixpi-hosted',
        }, {
            ...inventory,
            location: 'lixpi-hosted',
            profiles: [profile],
        })).toBeUndefined()
    })

    it('removes native auth modes that the platform cannot authorize', () => {
        const advertised = eligibleRunnerAdvertisement(enrollment, {
            ...inventory,
            profiles: [{
                ...inventory.profiles[0],
                authModes: ['lixpi-metered', 'customer-sign-in', 'customer-api-key'],
            }],
        })
        expect(advertised?.profiles[0].authModes).toEqual(['customer-api-key'])
    })

    it('validates enrollment scope, advertised profiles and capacity', () => {
        expect(eligibleRunnerAdvertisement(enrollment, inventory)).toEqual(inventory)

        for (const patch of [{runnerId:'another'}, {location:'lixpi-hosted'}, {freeSlots:3}, {profiles:[{
            profileId:'new',
            harness:'custom',
            owner:'customer',
        }]}])
            expect(eligibleRunnerAdvertisement(enrollment, {
                ...inventory,
                ...patch,
            })).toBeUndefined()

        expect(eligibleRunnerAdvertisement({
            ...enrollment,
            location:'lixpi-hosted',
        }, {
            ...inventory,
            location:'lixpi-hosted',
        })).toBeUndefined()
    })
    it('persists only the identity bound to the subject and limits replies to its inbox', async () => {
        const unsubscribe = vi.fn()
        const subscribe = vi.fn(() => ({unsubscribe}))
        const commit = vi.fn(async () => {})
        const replace = vi.fn(() => ({}))
        const directory = new AgentRunnerDirectory({getConnection:() => ({subscribe})} as never, {
            commit,
            replace,
        } as never, JSON.stringify([enrollment]))
        directory.start()
        const [, options] = subscribe.mock.calls[0] as unknown as [string,{callback:(error: null, message: unknown) => void}]
        const token = Buffer.from(enrollment.runnerId).toString('hex')
        const respond = vi.fn()
        const message = {
            subject:`conversation.runner.${token}.register`,
            reply:'unrelated.reply',
            json:() => inventory,
            data:new Uint8Array(0),
            respond,
        }
        options.callback(null, message)
        expect(respond).not.toHaveBeenCalled()
        options.callback(null, {
            ...message,
            reply:`_INBOX.runner.${token}.answer`,
        })
        await vi.waitFor(() => expect(respond).toHaveBeenCalledWith(JSON.stringify({accepted:true})))
        expect(replace).toHaveBeenCalledWith('RUNNERS#CUSTOMER#tenant-1', `RUNNER#${token}`, expect.objectContaining({runnerId:'host-1'}))
        directory.stop()
        expect(unsubscribe).toHaveBeenCalledOnce()
    })
})
