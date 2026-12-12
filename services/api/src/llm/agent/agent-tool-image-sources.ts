import {
    type ConversationTurn,
} from '@lixpi/constants'
import AssetModel from '../../models/asset.ts'
import { getAssetRequesterContext } from '../../services/asset-requester-context.ts'
import {
    isAssetAvailableInWorkspaceScope,
    requesterHasWorkspaceScope,
    scopeAssetRequesterToWorkspace,
} from '../../services/workspace-reference-scope.ts'
import {
    type AgentToolImageSourceAccess,
} from './agent-tool-images.ts'

type Principal = {
    userId: string
    workspaceId: string
    organizationId: string
}

export const allowsWorkspaceToolImages = (
    turn: ConversationTurn | undefined,
    delegated = false,
): boolean => !!turn && !delegated && !turn.delegation && !turn.sessionTask && turn.settings.contextMode !== 'explicit'

export const authorizeToolImageSources = async (
    principal: Principal,
    allowWorkspace: boolean,
    assertContextSources: (assetIds: readonly string[]) => Promise<void>,
    assetIds: readonly string[],
    sourceAccess: AgentToolImageSourceAccess,
): Promise<void> => {
    if (
        sourceAccess === 'workspace'
        && !allowWorkspace
    )
        throw new Error('AGENT_TOOL_IMAGE_UNAVAILABLE')

    if (sourceAccess === 'context')
        await assertContextSources(assetIds)

    if (!assetIds.length)
        return

    const requester = scopeAssetRequesterToWorkspace(await getAssetRequesterContext(principal.userId), principal)

    if (!requesterHasWorkspaceScope(requester, principal))
        throw new Error('AGENT_TOOL_IMAGE_UNAVAILABLE')

    await Promise.all(
        assetIds.map(async assetId => {
            const asset = await AssetModel.get({
                assetId,
                requester,
            })

            if (
                'error' in asset
                || !isAssetAvailableInWorkspaceScope(asset, principal)
                || asset.states.lifecycle !== 'active'
            )
                throw new Error('AGENT_TOOL_IMAGE_UNAVAILABLE')
        }),
    )
}
