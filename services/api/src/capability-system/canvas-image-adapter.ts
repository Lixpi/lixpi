import NatsService from '@lixpi/nats-service'
import {
    ChartRegistryClient,
    type Asset,
    type AssetDocumentRole,
    type AssetRenditionName,
    type ChartDefinitionPin,
    type ChartTemplateDefinition,
} from '@lixpi/constants'
import { warn } from '@lixpi/debug-tools'
import {
    type CanvasImageCaptureAccess,
} from '@lixpi/capability-system/backend'
import {
    canvasRenderLimits,
    type CanvasRenderAsset,
    type CanvasRenderAssetVersion,
} from '@lixpi/capability-system/workspace-canvas/render-contract'
import {
    buildNodesById,
    computeWorldBounds,
} from '@lixpi/canvas-engine/shared'
import AssetModel from '../models/asset.ts'
import AiModel from '../models/ai-model.ts'
import User from '../models/user.ts'
import Workspace from '../models/workspace.ts'
import AssetDocumentService from '../services/asset-document-service.ts'
import { collectReferencedAssetIds } from '../services/prosemirror-asset-references.ts'
import { getAssetRequesterContext } from '../services/asset-requester-context.ts'
import {
    getBlobObjectKey,
    getOrganizationBlobBucketName,
    hashBlobBytes,
} from '../services/blob-storage.ts'
import {
    isAssetAvailableInWorkspaceScope,
    scopeAssetRequesterToWorkspace,
} from '../services/workspace-reference-scope.ts'
import { AgentToolImages } from '../llm/agent/agent-tool-images.ts'
import { authorizeToolImageSources } from '../llm/agent/agent-tool-image-sources.ts'
import { AgentToolInvocation } from '../llm/agent/agent-tool-invocation.ts'
import { CanvasToolScope } from './canvas-tool-scope.ts'
import { CanvasRendererClient } from './canvas-renderer-client.ts'
import { capabilityArtifactBackendRegistry } from './capability-artifacts.ts'

const documentRoles = ['content', 'conversation', 'capabilityArtifact'] as const satisfies AssetDocumentRole[]
const rasterTypes = new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/avif',
    'image/gif',
])
const maxDocumentBytes = 2 * 1024 * 1024
const chartRequestTimeoutMs = 5000

const createChartRegistry = (): ChartRegistryClient =>
    new ChartRegistryClient({
        baseUrl: new URL(process.env.COMPOSITION_CATALOG_URL ?? 'http://lixpi-svg-shapes:3004/'),
        fetch: async (input, init) => await fetch(
            input,
            {
                ...init,
                signal: AbortSignal.timeout(chartRequestTimeoutMs),
            },
        ),
    })

const getRendition = (asset: Asset) => {
    const media = asset.media

    if (!media)
        return undefined

    const priority: AssetRenditionName[] = media.kind === 'image'
        ? ['preview', 'canonical', 'original', 'thumbnail']
        : ['poster']

    return priority.map(name => media.renditions[name]).find(
        rendition => rendition?.status === 'ready'
            && rendition.blobHash && rendition.mimeType && rasterTypes.has(rendition.mimeType),
    )
}

export class CanvasImageAdapter {
    // Published revisions never change, so captures share the loaded ones.
    private charts?: Pick<ChartRegistryClient, 'template'>

    constructor(private readonly renderer = new CanvasRendererClient()) {}

    readonly access: CanvasImageCaptureAccess = async context => {
        const execution = CanvasToolScope.current()

        if (execution.modelAcceptsImageInput === false)
            throw new Error('AGENT_MODEL_IMAGE_UNSUPPORTED')

        if (!this.renderer.configured)
            throw new Error('CANVAS_RENDER_UNAVAILABLE')

        const { owner } = execution
        const job = owner.job
        const allowWorkspace = execution.allowWorkspaceImageSources === true
        let capturedAppearance: string | undefined

        if (
            context.origin !== 'model'
            || context.workspaceId !== job.workspaceId
            || context.organizationId !== job.organizationId
            || context.userId !== job.userId
            || context.conversationAssetId !== job.conversationAssetId
        )
            throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE')

        const signal = owner.abort.signal
        const assertCurrent = async () => {
            signal.throwIfAborted()
            await execution.assertContextCurrent?.()
            await owner.fences(execution.continuationEpoch)
        }
        const readWorkspace = async () => {
            await assertCurrent()
            const workspace = await Workspace.getWorkspace(job)

            if (
                'error' in workspace
                || workspace.deletingAt
                || workspace.organizationId !== job.organizationId
            )
                throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE')

            return workspace
        }
        const readAsset = async (assetId: string) => {
            const requester = scopeAssetRequesterToWorkspace(await getAssetRequesterContext(job.userId), job)
            const asset = await AssetModel.get({
                assetId,
                requester,
            })

            if (
                'error' in asset
                || !isAssetAvailableInWorkspaceScope(asset, job)
                || asset.states.lifecycle !== 'active'
            )
                throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE')

            return asset
        }

        return {
            workspaceId: job.workspaceId,
            readGraph: async () => {
                const [workspace, user, models] = await Promise.all([readWorkspace(), User.get(job.userId), AiModel.listAiModels()])
                capturedAppearance = user?.preferences?.appearance
                const byId = buildNodesById(workspace.canvasState.nodes)

                return {
                    canvasState: workspace.canvasState,
                    canvasRevision: workspace.canvasStateUpdatedAt ?? workspace.updatedAt,
                    appearance: capturedAppearance,
                    models,
                    projectedBounds: new Map(
                        workspace.canvasState.nodes.map(node => [node.nodeId, computeWorldBounds(node, byId)]),
                    ),
                }
            },
            readAssets: async assetIds => {
                const assets: CanvasRenderAsset[] = []
                const references = new Set(assetIds)
                let mediaBytes = 0
                let documentBytes = 0

                for (const assetId of references) {
                    await assertCurrent()

                    if (!allowWorkspace) {
                        try {
                            await execution.assertReadTargets([assetId])
                        } catch {
                            throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE')
                        }
                    }

                    const asset = await readAsset(assetId)
                    const documents: CanvasRenderAsset['documents'] = {}

                    for (const role of documentRoles) {
                        const pointer = asset.documents[role]

                        if (!pointer)
                            continue

                        if (pointer.byteSize > maxDocumentBytes - documentBytes)
                            throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE')

                        const snapshot = await AssetDocumentService.loadCurrentSnapshot(asset, role)

                        if (!snapshot)
                            throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE')

                        documentBytes += Buffer.byteLength(
                            JSON.stringify(snapshot.doc),
                        )

                        if (documentBytes > maxDocumentBytes)
                            throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE')

                        documents[role] = {
                            doc: snapshot.doc,
                            version: snapshot.version,
                        }

                        for (const reference of collectReferencedAssetIds(snapshot.doc))
                            references.add(reference)

                        if (
                            role === 'capabilityArtifact'
                            && asset.artifact
                        ) {
                            const definition = capabilityArtifactBackendRegistry.get(asset.artifact.artifactTypeId)

                            for (const reference of definition?.collectReferencedAssetIds(snapshot.doc) ?? [])
                                references.add(reference)
                        }

                        if (references.size > canvasRenderLimits.maxAssets)
                            throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE')
                    }

                    const rendition = getRendition(asset)
                    const maxBytes = Math.min(canvasRenderLimits.maxAssetBytes, canvasRenderLimits.maxMediaBytes - mediaBytes)
                    const media = rendition?.blobHash
                        && rendition.mimeType
                        ? await this.readMedia(
                            asset.organizationId,
                            rendition.blobHash,
                            rendition.name,
                            rendition.mimeType,
                            maxBytes,
                            signal,
                        )
                        : undefined
                    mediaBytes += media?.bytes.byteLength ?? 0

                    if (
                        asset.media
                        && asset.media.kind !== 'audio'
                        && !media
                    )
                        throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE')

                    assets.push({
                        asset,
                        documents,
                        ...(media && { media }),
                    })
                }

                return assets
            },
            readCharts: async pins => {
                await assertCurrent()

                return await this.readCharts(pins)
            },
            render: async input => await this.renderer.render(input, signal),
            publish: async (image, assets) => {
                const [workspace, user] = await Promise.all([readWorkspace(), User.get(job.userId)])

                if (
                    (workspace.canvasStateUpdatedAt ?? workspace.updatedAt) !== image.canvasRevision
                    || user?.preferences?.appearance !== capturedAppearance
                )
                    throw new Error('STALE_CANVAS_STATE')

                const assetVersions: CanvasRenderAssetVersion[] = []

                for (const {
                    asset,
                    documents,
                    media,
                } of assets) {
                    const current = await readAsset(asset.assetId)

                    if (current.revision !== asset.revision)
                        throw new Error('STALE_CANVAS_STATE')

                    const versions: CanvasRenderAssetVersion['documents'] = {}

                    for (const role of documentRoles) {
                        const document = documents[role]

                        if (!document)
                            continue

                        const snapshot = await AssetDocumentService.loadCurrentSnapshot(current, role)

                        if (snapshot?.version !== document.version)
                            throw new Error('STALE_CANVAS_STATE')

                        versions[role] = document.version
                    }

                    const blobHash = media && current.media?.renditions[media.name]?.blobHash

                    if (
                        media
                        && (!blobHash || blobHash !== asset.media?.renditions[media.name]?.blobHash)
                    )
                        throw new Error('STALE_CANVAS_STATE')

                    assetVersions.push({
                        assetId: asset.assetId,
                        revision: asset.revision,
                        documents: versions,
                        ...(media && blobHash && { media: {
                            name: media.name,
                            blobHash,
                        } }),
                    })
                }

                const captureId = await new AgentToolImages().publish(
                    {
                        ...job,
                        runId: context.runId,
                        continuationEpoch: execution.continuationEpoch,
                        invocationId: execution.invocationId,
                        signal,
                        assertCurrent,
                        assertReadTargets: async (assetIds, mode) => await authorizeToolImageSources(
                            job,
                            allowWorkspace,
                            execution.assertReadTargets,
                            assetIds,
                            mode,
                        ),
                    },
                    AgentToolInvocation.current(),
                    image,
                    assets.map(({ asset }) => asset.assetId),
                    allowWorkspace ? 'workspace' : 'context',
                )

                return {
                    captureId,
                    canvasRevision: image.canvasRevision,
                    bounds: image.bounds,
                    width: image.width,
                    height: image.height,
                    mimeType: image.mimeType,
                    complete: image.complete,
                    diagnostics: image.diagnostics,
                    assetVersions,
                }
            },
        }
    }

    // Leaves out a definition that cannot be loaded. The renderer decides whether
    // a chart it draws needs that one.
    private async readCharts(pins: readonly ChartDefinitionPin[]): Promise<ChartTemplateDefinition[]> {
        const registry = (this.charts ??= createChartRegistry())
        const definitions = await Promise.all(
            pins.map(async ({
                id,
                revision,
            }) => {
                try {
                    return [await registry.template(id, revision)]
                } catch (error) {
                    warn(`Chart definition ${id} revision ${revision} is unavailable for canvas rendering`, error)

                    return []
                }
            }),
        )

        return definitions.flat()
    }

    private async readMedia(
        organizationId: string,
        blobHash: string,
        name: AssetRenditionName,
        mimeType: string,
        maxBytes: number,
        signal: AbortSignal,
    ): Promise<NonNullable<CanvasRenderAsset['media']>> {
        try {
            const bytes = await NatsService.getInstance()?.getObject(
                getOrganizationBlobBucketName(organizationId),
                getBlobObjectKey(blobHash),
                {
                    maxBytes,
                    signal,
                },
            )

            if (
                bytes?.length
                && hashBlobBytes(bytes) === blobHash
            )
                return {
                    name,
                    bytes,
                    mimeType,
                }
        } catch {
            signal.throwIfAborted()
        }

        throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE')
    }
}
