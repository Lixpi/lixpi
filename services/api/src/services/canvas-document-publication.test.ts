import {
    type Asset,
} from '@lixpi/constants'
import {
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import { ConversationRepository } from '../llm/agent/conversation-repository.ts'
import {
    CanvasDocumentPublication,
    type CanvasDocumentEdit,
} from './canvas-document-publication.ts'

const edit: CanvasDocumentEdit = {
    organizationId: 'org',
    assetId: 'document',
    workspaceId: 'workspace',
    role: 'content',
    expectedVersion: 7,
    step: {
        msgId: 'accepted-step',
        clientId: 'canvas-owner',
        step: {
            stepType: 'replace',
            from: 1,
            to: 1,
        },
    },
}
const source = {
    conversationAssetId: 'conversation',
    userId: 'user',
}
const staleFence: TransactOperation = {
    type: 'check',
    tableName: 'Conversations',
    key: {
        pk: 'attempt',
        sk: 'EXECUTION#participant',
    },
    conditionExpression: '#owner = :current',
    expressionAttributeNames: { '#owner': 'ownerId' },
    expressionAttributeValues: { ':current': 'stale-owner' },
}
const assetMutation: TransactOperation = {
    type: 'update',
    tableName: 'Assets',
    key: { assetId: edit.assetId },
    updates: { version: 8 },
}

const fixture = () => {
    const data = new Map<string, unknown>()
    const key = (row: Record<string, unknown>) => JSON.stringify([row.pk, row.sk])
    const database = {
        getItem: async ({ key: item }: { key: Record<string, unknown> }) => data.get(key(item)),
        transactWrite: vi.fn(async ({ operations }: { operations: TransactOperation[] }) => {
            if (operations.some(operation => operation.type === 'check' && operation.conditionExpression === staleFence.conditionExpression))
                throw new Error('STALE_OWNER')

            for (const operation of operations) {
                if (operation.type === 'put')
                    data.set(key(operation.item), operation.item)
                else if (operation.type === 'delete')
                    data.delete(key(operation.key))
            }
        }),
    }
    let version = 7
    const transport = {
        getCurrentSubjectState: vi.fn(async () => ({
            documentVersion: version,
            subjectSeq: version,
            streamSequence: version,
        })),
        submitSteps: vi.fn(async () => {
            version++

            return {
                status: 'ACCEPTED' as const,
                version,
            }
        }),
        replay: vi.fn(async () => []),
    }
    const asset = vi.fn(async () => ({
        organizationId: 'org',
        documents: { content: { version: 8 } },
    }) as Asset)
    const schedule = vi.fn()
    const open = () => new CanvasDocumentPublication(
        new ConversationRepository(database as unknown as ConstructorParameters<typeof ConversationRepository>[0], 'Conversations'),
        {
            transport: () => transport,
            asset,
            schedule,
            now: () => 1000,
        },
    )

    return {
        open,
        database,
        transport,
        schedule,
    }
}

describe('durable Canvas document publication', () => {
    it('submits the document pointer and outbox together and never schedules a rejected attempt', async () => {
        const {
            open,
            database,
            transport,
            schedule,
        } = fixture()
        const publication = open()
        await expect(publication.admit(edit, source, 7, [assetMutation, staleFence])).rejects.toThrow('STALE_OWNER')
        const operations = database.transactWrite.mock.calls[0][0].operations
        expect(operations).toEqual(expect.arrayContaining([
            assetMutation,
            staleFence,
            expect.objectContaining({
                type: 'put',
                item: expect.objectContaining({ sk: 'PENDING' }),
            }),
            expect.objectContaining({
                type: 'put',
                item: expect.objectContaining({ purpose: 'canvas-document-publication' }),
            }),
        ]))
        expect(await publication.hasPending(edit)).toBe(false)
        expect(schedule).not.toHaveBeenCalled()
        expect(transport.submitSteps).not.toHaveBeenCalled()
    })

    it('resumes accepted work after restart and ignores a duplicate delivery', async () => {
        const {
            open,
            transport,
            schedule,
        } = fixture()
        const job = await open().admit(edit, source, 7, [assetMutation])
        const recovered = open()
        expect(await recovered.hasPending(edit)).toBe(true)
        expect(schedule).toHaveBeenCalledWith(job.dueAt)
        await recovered.project(job)
        expect(transport.submitSteps).toHaveBeenCalledWith({
            ...edit,
            baseVersion: 7,
            steps: [edit.step],
        })
        expect(await recovered.hasPending(edit)).toBe(false)
        await open().project(job)
        expect(transport.submitSteps).toHaveBeenCalledOnce()
    })

    it('accepts an already published step only when its stable identity matches', async () => {
        const {
            open,
            transport,
        } = fixture()
        const job = await open().admit(edit, source, 7, [assetMutation])
        transport.submitSteps.mockImplementation(async () => ({
            status: 'CONFLICT',
            currentVersion: 8,
        }) as never)
        await expect(open().project(job)).rejects.toThrow('CANVAS_DOCUMENT_PUBLICATION_CONFLICT')
        expect(await open().hasPending(edit)).toBe(true)

        transport.replay.mockResolvedValue([{
            kind: 'STEP',
            version: 8,
            msgId: edit.step.msgId,
        }] as never)
        await open().project(job)
        expect(await open().hasPending(edit)).toBe(false)
    })

    it('rejects conversation transcript steps before writing an outbox', async () => {
        const {
            open,
            database,
        } = fixture()
        await expect(open().admit({
            ...edit,
            role: 'conversation',
        } as unknown as CanvasDocumentEdit, source, 7, [assetMutation]))
            .rejects.toThrow('CANVAS_DOCUMENT_ROLE_UNAVAILABLE')
        expect(database.transactWrite).not.toHaveBeenCalled()
    })
})
