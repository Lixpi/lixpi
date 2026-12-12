import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type ConversationTurn,
} from '@lixpi/constants'
import AssetModel from '../../models/asset.ts'
import { getAssetRequesterContext } from '../../services/asset-requester-context.ts'
import {
    allowsWorkspaceToolImages,
    authorizeToolImageSources,
} from './agent-tool-image-sources.ts'

vi.mock('../../models/asset.ts', () => ({ default: { get: vi.fn() } }))
vi.mock('../../services/asset-requester-context.ts', () => ({ getAssetRequesterContext: vi.fn() }))

const principal = {
    userId: 'owner',
    workspaceId: 'canvas',
    organizationId: 'organization',
}
const turn = (mode: ConversationTurn['settings']['contextMode']) => ({ settings: { contextMode: mode } }) as ConversationTurn

describe('agent tool image source authority', () => {
    it('allows an ordinary mixed-context turn to render a workspace Asset without first attaching it', async () => {
        vi.mocked(getAssetRequesterContext).mockResolvedValue({
            userId: principal.userId,
            workspaceIds: [principal.workspaceId, 'unrelated-workspace'],
            editableWorkspaceIds: [principal.workspaceId],
            organizationIds: [principal.organizationId],
        })
        vi.mocked(AssetModel.get).mockResolvedValue({
            organizationId: principal.organizationId,
            scope: 'workspace',
            scopeOwnerId: principal.workspaceId,
            states: { lifecycle: 'active' },
        } as Awaited<ReturnType<typeof AssetModel.get>>)
        const context = vi.fn(async () => { throw new Error('Not attached') })

        await expect(authorizeToolImageSources(principal, allowsWorkspaceToolImages(turn('mixed')), context, ['document'], 'workspace')).resolves.toBeUndefined()
        expect(context).not.toHaveBeenCalled()
        expect(AssetModel.get).toHaveBeenCalledWith({
            assetId: 'document',
            requester: {
                userId: principal.userId,
                workspaceIds: [principal.workspaceId],
                editableWorkspaceIds: [principal.workspaceId],
                organizationIds: [principal.organizationId],
            },
        })
    })

    it('rejects workspace widening in explicit and delegated turns before Asset lookup', async () => {
        vi.mocked(AssetModel.get).mockClear()
        const context = vi.fn(async () => { throw new Error('Outside allowed context') })

        for (const allowed of [allowsWorkspaceToolImages(turn('explicit')), allowsWorkspaceToolImages(turn('mixed'), true)]) {
            expect(allowed).toBe(false)
            await expect(authorizeToolImageSources(principal, allowed, context, ['document'], 'workspace')).rejects.toThrow('AGENT_TOOL_IMAGE_UNAVAILABLE')
            await expect(authorizeToolImageSources(principal, allowed, context, ['document'], 'context')).rejects.toThrow('Outside allowed context')
        }

        expect(AssetModel.get).not.toHaveBeenCalled()
    })

    it('rejects a foreign workspace Asset even when the user can read both workspaces', async () => {
        vi.mocked(AssetModel.get).mockResolvedValue({
            organizationId: principal.organizationId,
            scope: 'workspace',
            scopeOwnerId: 'unrelated-workspace',
            states: { lifecycle: 'active' },
        } as Awaited<ReturnType<typeof AssetModel.get>>)

        await expect(authorizeToolImageSources(principal, true, async () => {}, ['foreign'], 'workspace')).rejects.toThrow('AGENT_TOOL_IMAGE_UNAVAILABLE')
    })
})
