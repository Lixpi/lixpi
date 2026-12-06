import { afterEach, describe, expect, it, vi } from 'vitest'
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

afterEach(() => vi.unstubAllEnvs())

describe('runner directory', () => {
    it('exposes only configured model metadata from the approved local runner', () => {
        vi.stubEnv('ENVIRONMENT', 'local')
        vi.stubEnv('AGENT_NATIVE_SANDBOX_RUNNER_ID', enrollment.runnerId)
        const revision = 'a'.repeat(64)
        const model = {
            modelId: 'local:host-1/reasoning',
            title: 'Local reasoning',
            route: `local-${revision.slice(0, 48)}`,
            revision,
            contextWindow: 8192,
            maxCompletionTokens: 2048,
            supportsImages: false,
        }
        const localEnrollment = {
            ...enrollment,
            capabilities: ['built-in-agent' as const],
        }
        const advertised = {
            ...inventory,
            builtInAgent: {
                capacity: 2,
                active: 0,
                routes: [model.route],
                models: [{
                    ...model,
                    baseUrl: 'http://private:1234',
                    apiKey: 'secret',
                }],
            },
        }
        expect(eligibleRunnerAdvertisement(localEnrollment, advertised)?.builtInAgent?.models).toEqual([model])
        expect(eligibleRunnerAdvertisement(enrollment, advertised)?.builtInAgent).toBeUndefined()
        expect(eligibleRunnerAdvertisement(localEnrollment, {
            ...advertised,
            builtInAgent: {
                ...advertised.builtInAgent,
                models: [{
                    ...model,
                    modelId: 'local:another/reasoning',
                }],
            },
        })?.builtInAgent).toBeUndefined()
        vi.stubEnv('ENVIRONMENT', 'production')
        expect(eligibleRunnerAdvertisement(localEnrollment, advertised)?.builtInAgent).toBeUndefined()
    })

    it('does not read another customer runner inventory during local model discovery', async () => {
        vi.stubEnv('ENVIRONMENT', 'local')
        vi.stubEnv('AGENT_NATIVE_SANDBOX_RUNNER_ID', enrollment.runnerId)
        const read = vi.fn()
        const directory = new AgentRunnerDirectory({} as never, { read } as never, JSON.stringify([
            {
                ...enrollment,
                capabilities: ['built-in-agent'],
            },
        ]))
        expect(await directory.localModels('another-tenant')).toEqual([])
        expect(read).not.toHaveBeenCalled()
    })

    it('binds local model dispatch to the designated customer runner and its advertised descriptor', async () => {
        vi.stubEnv('ENVIRONMENT', 'local')
        vi.stubEnv('AGENT_NATIVE_SANDBOX_RUNNER_ID', enrollment.runnerId)
        const revision = 'b'.repeat(64)
        const model = {
            modelId: 'local:host-1/reasoning',
            title: 'Local reasoning',
            route: `local-${revision.slice(0, 48)}`,
            revision,
            contextWindow: 8192,
            maxCompletionTokens: 2048,
            supportsImages: false,
        }
        const customer = {
            ...enrollment,
            capabilities: ['built-in-agent' as const],
        }
        const hosted = {
            runnerId: 'hosted-1',
            publicKey: createUser().getPublicKey(),
            location: 'lixpi-hosted' as const,
            profileIds: ['claude'],
            capabilities: ['built-in-agent' as const],
        }
        const advertised = {
            ...inventory,
            registeredAt: Date.now(),
            builtInAgent: {
                capacity: 2,
                active: 1,
                routes: [model.route, 'bedrock'],
                models: [model],
                environments: ['shared', 'dedicated'],
                dedicatedFreeSlots: 1,
            },
        }
        const spoofed = {
            ...advertised,
            runnerId: hosted.runnerId,
            location: hosted.location,
            profiles: [],
            builtInAgent: {
                ...advertised.builtInAgent,
                active: 0,
                environments: ['shared'],
                dedicatedFreeSlots: 0,
                models: [{
                    ...model,
                    modelId: 'local:hosted-1/reasoning',
                }],
            },
        }
        let customerAdvertisement = advertised
        const read = vi.fn(async (partition: string) => partition === 'RUNNERS#HOSTED' ? spoofed : customerAdvertisement)
        const directory = new AgentRunnerDirectory({} as never, { read } as never, JSON.stringify([customer, hosted]))

        expect(eligibleRunnerAdvertisement(hosted, spoofed)?.builtInAgent).toEqual({
            capacity: 2,
            active: 0,
            routes: ['bedrock'],
            environments: ['shared'],
            dedicatedFreeSlots: 0,
        })
        expect(await directory.localModels(customer.customerId)).toEqual([model])
        expect(await directory.localModels('another-tenant')).toEqual([])
        expect(await directory.builtInRunners(customer.customerId, model.route)).toEqual([customer.runnerId])
        expect(await directory.builtInRunners('another-tenant', model.route)).toEqual([])
        expect(await directory.builtInRunners(customer.customerId, 'bedrock')).toEqual([hosted.runnerId, customer.runnerId])
        expect(await directory.builtInRunners(customer.customerId, 'bedrock', 'dedicated')).toEqual([customer.runnerId])
        expect((await directory.listLiveProfiles(customer.customerId)).filter(profile => profile.harness === 'lixpi')).toEqual(expect.arrayContaining([
            expect.objectContaining({
                profileId: 'lixpi-shared',
                isolation: 'shared',
                runnerId: hosted.runnerId,
            }),
            expect.objectContaining({
                profileId: 'lixpi-dedicated',
                isolation: 'dedicated',
                runnerId: customer.runnerId,
            }),
        ]))

        customerAdvertisement = {
            ...advertised,
            builtInAgent: {
                ...advertised.builtInAgent,
                models: [],
            },
        }
        expect(await directory.builtInRunners(customer.customerId, model.route)).toEqual([])
        expect(await directory.localModels(customer.customerId)).toEqual([])
    })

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
