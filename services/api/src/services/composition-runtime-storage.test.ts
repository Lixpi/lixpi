import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type WorkloadRecord,
} from '@lixpi/capability-system/backend'
import {
    type CompositionRepository,
} from '../models/composition-repository.ts'
import {
    type CompositionRegistry,
} from './composition-registry.ts'

vi.mock('../capability-system/composition-adapter.ts', () => ({ compositionRegistry: vi.fn() }))

import { CompositionRuntimeStorage } from './composition-runtime-storage.ts'

describe('durable composition runtime storage', () => {
    it('commits the workload row and pin reference together and destroys an instance with its reverse binding', async () => {
        const pin = {
            entryId: 'publisher/entry',
            revision: 1,
        }
        const record = {
            tenantId: 'organization',
            workspaceId: 'workspace',
            runtimeId: 'instance',
            pin,
            requestedBy: {
                principalId: 'owner',
                kind: 'user',
            },
            descriptor: { lifecycle: 'service' },
            phase: 'stopped',
            resourcesReleased: true,
            retainedMountIds: [],
            version: 1,
        } as WorkloadRecord
        const binding = {
            type: 'check',
            tableName: 'compositions',
            key: { pk: 'pin' },
            conditionExpression: 'exists',
        }
        const unbinding = {
            type: 'delete',
            tableName: 'compositions',
            key: { pk: 'reference' },
        }
        const write = vi.fn(async () => {})
        const readOne = vi.fn(async () => undefined as unknown)
        const registry = {
            prepareReferenceChanges: vi.fn(async () => ({ operations: [binding] })),
            bindReference: vi.fn(async () => ({
                operations: [binding],
                changed: true,
            })),
            unbindReference: vi.fn(async () => ({
                operations: [unbinding],
                changed: true,
            })),
        }
        const repository = {
            check: vi.fn((key, expected) => ({
                type: 'check',
                key,
                expected,
            })),
            readOne,
            write,
            create: vi.fn(item => ({
                type: 'put',
                item,
                conditionExpression: 'attribute_not_exists(pk)',
            })),
            replace: vi.fn((item, expected) => ({
                type: 'put',
                item,
                expected,
            })),
        }
        const storage = new CompositionRuntimeStorage(
            repository as unknown as CompositionRepository,
            registry as unknown as CompositionRegistry,
        )
        const scope = {
            tenantId: 'organization',
            workspaceId: 'workspace',
            principalId: 'owner',
        }
        expect(await storage.workloads.create(record)).toEqual({
            record,
            created: true,
        })
        expect(registry.bindReference).toHaveBeenCalledWith(
            {
                organizationId: 'organization',
                workspaceId: 'workspace',
                userId: 'owner',
            },
            {
                kind: 'deployment',
                id: 'instance',
            },
            pin,
        )
        expect(write).toHaveBeenCalledWith([
            expect.objectContaining({ item: expect.objectContaining({ value: record }) }),
            binding,
        ], 'runtime.createWorkload')
        readOne.mockResolvedValue({ value: record })
        const newPin = {
            ...pin,
            revision: 2,
        }
        await expect(storage.bindingFence(scope, record.runtimeId, newPin)).rejects.toThrow('COMPOSITION_DEPLOYMENT_MISMATCH')
        expect(await storage.bindingFence(scope, record.runtimeId, pin)).toMatchObject({ expected: { version: 1 } })
        const updated = {
            ...record,
            pin: newPin,
            version: 2,
        }
        expect(await storage.workloads.replace(updated, 1)).toBe(false)
        expect(await storage.workloads.replace(updated, 1, 29)).toBe(true)
        expect(write).toHaveBeenCalledWith([
            expect.objectContaining({ item: expect.objectContaining({ value: updated }) }),
            binding,
            expect.objectContaining({
                type: 'check',
                key: { workspaceId: 'workspace' },
                expressionAttributeValues: {
                    ':tenant': 'organization',
                    ':revision': 29,
                },
            }),
        ], 'runtime.replaceWorkload')
        expect(await storage.destroyWorkload(scope, record.runtimeId, record.version)).toBe(true)
        expect(registry.unbindReference).toHaveBeenCalledWith(
            {
                organizationId: 'organization',
                workspaceId: 'workspace',
                userId: 'owner',
            },
            {
                kind: 'deployment',
                id: 'instance',
            },
            pin,
        )
        expect(write).toHaveBeenCalledWith([
            expect.objectContaining({
                item: expect.objectContaining({
                    deleted: true,
                    runtimeId: 'instance',
                }),
                expected: { version: 1 },
            }),
            unbinding,
        ], 'runtime.destroyWorkload')
    })

    it('refuses to destroy a stopped instance with retained data or running compute', async () => {
        const record = {
            phase: 'stopped',
            resourcesReleased: true,
            retainedMountIds: ['volume'],
            version: 1,
        }
        const readOne = vi.fn(async () => ({ value: record }))
        const write = vi.fn()
        const storage = new CompositionRuntimeStorage(
            {
                readOne,
                write,
            } as unknown as CompositionRepository,
            {} as CompositionRegistry,
        )
        const scope = {
            tenantId: 'org',
            workspaceId: 'workspace',
            principalId: 'owner',
        }
        expect(await storage.destroyWorkload(scope, 'instance', 1)).toBe(false)
        readOne.mockResolvedValue({ value: {
            ...record,
            phase: 'running',
            retainedMountIds: [],
        } })
        expect(await storage.destroyWorkload(scope, 'instance', 1)).toBe(false)
        expect(write).not.toHaveBeenCalled()
    })
})
