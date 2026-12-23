import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { v5 as uuidv5 } from 'uuid'
import {
    readCanvasShapeConfiguration,
    resolveCanvasViewerActor,
    type CanvasCollaborationActor,
    type CanvasCollaborationChanges,
    type CanvasCollaborationLease,
    type CanvasCollaborationPresence,
    type CanvasCollaborationSnapshot,
    type CanvasNode,
    type CanvasNodeDimensions,
    type CanvasNodePosition,
    type CanvasShapeConfiguration,
    type CanvasShapeStyle,
    type CanvasState,
    type ChartCanvasNode,
    type ChartSpec,
    type CompositionCanvasNode,
    type ShapeCanvasNode,
    type WorkspaceEdge,
} from '@lixpi/constants'
import {
    compositionPinKey,
    resolveCompositionConfiguration,
    validateCompositionConnection,
    type CompositionInstance,
    type CompositionPin,
} from '@lixpi/svg-shapes-library/compositions'
import {
    checkCompositionPortPayload,
    compareCompositionRevisions,
} from '@lixpi/svg-shapes-library/composition-compatibility'
import {
    getCanvasAgentNodeTypes,
    CANVAS_SHAPE_DEFAULT_DIMENSIONS,
} from './canvas-node-catalog.ts'
import {
    createCanvasDocumentContent,
    prepareCanvasDocumentStep,
    validateDocumentChartSources,
} from './canvas-agent-documents.ts'
import { readAgentChart } from './chart-agent-catalog.ts'
import {
    CanvasAgentLayoutConflict,
    CanvasAgentLayoutPreviewError,
    canvasAgentLayoutFeedback,
    canvasAgentLayoutPreviewId,
    canvasAgentStateAfter,
    evaluateCanvasAgentLayout,
    findCanvasAgentInsertion,
    isCanvasLayoutServerOwned,
    planCanvasAgentLayout,
    type CanvasAgentLayoutSpec,
} from './canvas-agent-layout.ts'
import {
    type CanvasAgentDocumentEdit,
    type CanvasAgentDocumentRole,
    type CanvasAgentPreparedImport,
    type CanvasAgentSession,
    type CanvasCameraEdit,
    type CanvasConnectionEdit,
    type CanvasNodePatch,
    type CanvasPlacement,
    type CanvasShapePatch,
} from './canvas-agent-ports.ts'

const MAX_CANVAS_COMMIT_ATTEMPTS = 8

const waitForCanvasCommitRetry = async (
    error: unknown,
    attempt: number,
    signal: AbortSignal,
): Promise<void> => {
    if (
        !(error instanceof Error)
        || error.message !== 'STALE_CANVAS_STATE'
        || attempt >= MAX_CANVAS_COMMIT_ATTEMPTS
    )
        throw error

    signal.throwIfAborted()
    await delay(
        Math.random() * 20,
        undefined,
        { signal },
    )
}

const graph = (snapshot: CanvasCollaborationSnapshot): CanvasState => {
    if (!snapshot.canvasState)
        throw new Error('CANVAS_STATE_UNAVAILABLE')

    return snapshot.canvasState
}

const nodeById = (
    state: CanvasState,
    nodeId: string,
): CanvasNode => {
    const node = state.nodes.find(item => item.nodeId === nodeId)

    if (!node)
        throw new Error('CANVAS_NODE_NOT_FOUND')

    return node
}

const assetOf = (node: CanvasNode): string => {
    if (
        !('assetId' in node)
        || !node.assetId
        || node.type === 'operationStatus'
    )
        throw new Error('CANVAS_NODE_HAS_NO_ASSET')

    return node.assetId
}

const nodeTarget = (id: string): string => `node:${id}`
const edgeTarget = (id: string): string => `edge:${id}`
const assetTarget = (id: string): string => `asset:${id}`

export const withCanvasAgentLeases = async <T>(
    session: CanvasAgentSession,
    targets: string[],
    work: (leases: CanvasCollaborationLease[]) => Promise<T>,
): Promise<T> => {
    const leases: CanvasCollaborationLease[] = []

    try {
        for (const target of [...new Set(targets)].sort())
            leases.push(await session.acquire(target))

        session.signal.throwIfAborted()

        return await work(leases)
    } finally {
        await Promise.allSettled(
            leases.map(lease => session.release(lease)),
        )
    }
}

const worldPosition = (
    node: CanvasNode,
    resolveParent: (nodeId: string) => CanvasNode,
): CanvasNodePosition => {
    let position = { ...node.position }
    let parentId = node.parentId
    const visited = new Set([node.nodeId])

    while (parentId) {
        if (visited.has(parentId))
            throw new Error('CANVAS_NODE_PARENT_CYCLE')

        const parent = resolveParent(parentId)
        visited.add(parentId)
        position = {
            x: position.x + parent.position.x,
            y: position.y + parent.position.y,
        }
        parentId = parent.parentId
    }

    return position
}

const proposeGeometry = (
    state: CanvasState,
    patches: CanvasNodePatch[],
): CanvasNode[] => {
    const pending = new Set<string>()
    const requested = new Map(
        patches.map(patch => [patch.nodeId, patch]),
    )
    const resolved = new Map<string, CanvasNode>()
    const resolve = (nodeId: string): CanvasNode => {
        const previous = resolved.get(nodeId)

        if (previous)
            return previous

        const node = nodeById(state, nodeId)
        const patch = requested.get(nodeId)

        if (!patch)
            return node

        if (pending.has(nodeId))
            throw new Error('CANVAS_NODE_PARENT_CYCLE')

        pending.add(nodeId)
        const parentId = patch.parentId === undefined ? node.parentId : (patch.parentId ?? undefined)
        let position = patch.position ?? node.position

        if (
            !patch.position
            && (patch.offset || parentId !== node.parentId)
        ) {
            const original = worldPosition(node, id => nodeById(state, id))
            const parent = parentId ? worldPosition(
                resolve(parentId),
                resolve,
            ) : {
                x: 0,
                y: 0,
            }
            position = {
                x: original.x - parent.x + (patch.offset?.x ?? 0),
                y: original.y - parent.y + (patch.offset?.y ?? 0),
            }
        }

        const next = {
            ...node,
            position,
            dimensions: patch.dimensions ?? node.dimensions,
        }

        if (parentId) {
            nodeById(state, parentId)
            next.parentId = parentId
        } else {
            delete next.parentId

            if (next.extent === 'parent')
                delete next.extent
        }

        pending.delete(nodeId)
        resolved.set(nodeId, next)

        return next
    }

    return patches.map(patch => resolve(patch.nodeId))
}

const placementNode = (
    asset: CanvasAgentPreparedImport['asset'],
    nodeId: string,
    placement: CanvasPlacement & { position: CanvasNodePosition },
): CanvasNode => {
    const aspectRatio = asset.media?.aspectRatio
    const dimensions = placement.dimensions ?? (asset.media?.kind === 'audio'
        ? {
            width: 360,
            height: 96,
        }
        : asset.media
            || asset.artifact
            ? {
                width: 600,
                height: 600 / (aspectRatio
                    && aspectRatio > 0
                    ? aspectRatio
                    : 1),
            }
            : {
                width: 400,
                height: 350,
            })
    const node = {
        nodeId,
        assetId: asset.assetId,
        position: placement.position,
        dimensions,
        ...(placement.parentId ? { parentId: placement.parentId } : {}),
    }

    if (asset.artifact)
        return {
            ...node,
            type: 'capabilityArtifact',
            artifactTypeId: asset.artifact.artifactTypeId,
        }

    if (asset.media)
        return {
            ...node,
            type: asset.media.kind === 'document' ? 'mediaDocument' : asset.media.kind,
        }

    if (asset.documents.content)
        return {
            ...node,
            type: 'document',
        }

    throw new Error('CANVAS_ASSET_HAS_NO_PLACEABLE_CONTENT')
}

const shapeConfiguration = (node: ShapeCanvasNode): CanvasShapeConfiguration =>
    readCanvasShapeConfiguration({
        shape: node.shape,
        style: node.style,
        text: node.text,
        textColor: node.textColor,
    })

// Applies a configuration patch to a shape. A style field set to null removes
// that part, and text or text color set to null removes it.
const configureShape = (
    node: ShapeCanvasNode,
    patch: CanvasShapePatch,
): ShapeCanvasNode => {
    const style: CanvasShapeStyle = {
        ...node.style,
        ...Object.fromEntries(
            Object.entries(patch.style ?? {}).filter(([, value]) => value !== undefined),
        ),
    }
    const text = patch.text === undefined ? node.text : (patch.text ?? undefined)
    const textColor = patch.textColor === undefined ? node.textColor : (patch.textColor ?? undefined)
    const {
        text: _text,
        textColor: _textColor,
        ...geometry
    } = node

    return {
        ...geometry,
        ...readCanvasShapeConfiguration({
            shape: patch.shape ?? node.shape,
            style,
            text,
            textColor,
        }),
    }
}

const compositionAccess = (session: CanvasAgentSession) => {
    if (!session.compositions)
        throw new Error('CANVAS_COMPOSITIONS_UNAVAILABLE')

    return session.compositions
}

export const compositionConnections = (
    state: CanvasState,
    nodeId: string,
): Record<string, number> => {
    const connections: Record<string, number> = {}

    for (const edge of state.edges) {
        const port = edge.sourceNodeId === nodeId
            ? edge.sourcePortId
            : edge.targetNodeId === nodeId
                ? edge.targetPortId
                : undefined

        if (port)
            connections[port] = (connections[port] ?? 0) + 1
    }

    return connections
}

export const validateCanvasCompositionChanges = async (
    previous: CanvasState,
    next: CanvasState,
    access?: CanvasAgentSession['compositions'],
    repairNodeIds: readonly string[] = [],
): Promise<void> => {
    const resolve = async (pin: CompositionPin) => {
        if (!access)
            throw new Error('CANVAS_COMPOSITIONS_UNAVAILABLE')

        const manifest = await access.resolve(pin)

        if (compositionPinKey(manifest.pin) !== compositionPinKey(pin))
            throw new Error('CANVAS_COMPOSITION_PIN_MISMATCH')

        return manifest
    }
    const changed = new Set<string>()
    const repairs = new Set(repairNodeIds)

    for (const node of next.nodes) {
        if (node.type !== 'composition')
            continue

        const old = previous.nodes.find(item => item.nodeId === node.nodeId)

        if (
            old?.type === 'composition'
            && isDeepStrictEqual(old.composition, node.composition)
        )
            continue

        const manifest = await resolve(node.composition.pin)
        resolveCompositionConfiguration(manifest, node.composition.configuration)

        if (node.composition.deploymentId) {
            if (!access?.authorizeDeployment)
                throw new Error('CANVAS_COMPOSITION_DEPLOYMENT_UNAVAILABLE')

            await access.authorizeDeployment(node.composition.pin, node.composition.deploymentId)
        }

        if (
            old?.type === 'composition'
            && compositionPinKey(old.composition.pin) !== compositionPinKey(node.composition.pin)
        ) {
            if (repairs.has(node.nodeId)) {
                const unchangedGeometry = old.parentId === node.parentId
                    && isDeepStrictEqual(old.position, node.position)
                    && isDeepStrictEqual(old.dimensions, node.dimensions)
                    && isDeepStrictEqual(old.extent, node.extent)
                    && old.expandParent === node.expandParent
                const incident = (state: CanvasState) => new Map(
                    state.edges.filter(edge => edge.sourceNodeId === node.nodeId || edge.targetNodeId === node.nodeId).map(
                        edge => [edge.edgeId, edge],
                    ),
                )

                if (
                    !unchangedGeometry
                    || !isDeepStrictEqual(
                        incident(previous),
                        incident(next),
                    )
                )
                    throw new Error('INVALID_CANVAS_COMPOSITION_REPAIR')

                let unavailable = false

                try {
                    await resolve(old.composition.pin)
                } catch {
                    unavailable = true
                }

                if (!unavailable)
                    throw new Error('CANVAS_COMPOSITION_REPAIR_NOT_REQUIRED')

                repairs.delete(node.nodeId)
            } else {
                const compatibility = compareCompositionRevisions({
                    current: await resolve(old.composition.pin),
                    candidate: manifest,
                    configuration: node.composition.configuration,
                    connections: compositionConnections(previous, node.nodeId),
                })

                if (compatibility.status !== 'compatible')
                    throw new Error('CANVAS_COMPOSITION_UPGRADE_REVIEW_REQUIRED')
            }
        }

        changed.add(node.nodeId)
    }

    if (repairs.size)
        throw new Error('INVALID_CANVAS_COMPOSITION_REPAIR')

    for (const edge of next.edges) {
        if (
            !edge.sourcePortId
            && !edge.targetPortId
        )
            continue

        const old = previous.edges.find(item => item.edgeId === edge.edgeId)

        if (
            old
            && old.sourcePortId === edge.sourcePortId
            && old.targetPortId === edge.targetPortId
            && old.sourceNodeId === edge.sourceNodeId
            && old.targetNodeId === edge.targetNodeId
            && !changed.has(edge.sourceNodeId)
            && !changed.has(edge.targetNodeId)
        )
            continue

        const sourceNode = nodeById(next, edge.sourceNodeId)
        const targetNode = nodeById(next, edge.targetNodeId)

        if (
            sourceNode.type !== 'composition'
            || targetNode.type !== 'composition'
        )
            throw new Error('CANVAS_COMPOSITION_PORT_ENDPOINT_REQUIRED')

        const sourceManifest = await resolve(sourceNode.composition.pin)
        const targetManifest = await resolve(targetNode.composition.pin)
        const source = sourceManifest.ports.find(port => port.id === edge.sourcePortId)
        const target = targetManifest.ports.find(port => port.id === edge.targetPortId)

        if (
            !source
            || !target
        )
            throw new Error('CANVAS_COMPOSITION_PORT_NOT_FOUND')

        const issues = validateCompositionConnection({
            source,
            target,
            sourceConnections: next.edges.filter(
                item => item.edgeId !== edge.edgeId && item.sourceNodeId === edge.sourceNodeId && item.sourcePortId === source.id,
            ).length,
            targetConnections: next.edges.filter(
                item => item.edgeId !== edge.edgeId && item.targetNodeId === edge.targetNodeId && item.targetPortId === target.id,
            ).length,
        })

        if (
            issues.length
            || checkCompositionPortPayload({
                sourceManifest,
                source,
                targetManifest,
                target,
            }).status !== 'compatible'
        )
            throw new Error('CANVAS_COMPOSITION_PORT_INCOMPATIBLE')
    }
}

export class CanvasAgentOperations {
    constructor(private readonly session: CanvasAgentSession) {}

    async listNodeTypes(): Promise<object> {
        return {
            nodeTypes: getCanvasAgentNodeTypes(),
            compositions: await this.session.compositions?.list() ?? [],
        }
    }

    async getComposition(pin: CompositionPin): Promise<object> {
        return await compositionAccess(this.session).resolve(pin)
    }

    private assertLayout(
        snapshot: CanvasCollaborationSnapshot,
        proposed: CanvasState,
    ) {
        const feedback = evaluateCanvasAgentLayout(
            graph(snapshot),
            proposed,
            snapshot.canvasRevision,
            this.session.assessRoutes,
        )

        if (feedback.violationCount)
            throw new CanvasAgentLayoutConflict(feedback)

        return feedback
    }

    private layoutFeedback(
        state: CanvasState,
        revision: number,
    ) {
        return canvasAgentLayoutFeedback(
            state,
            revision,
            undefined,
            this.session.assessRoutes?.(state),
        )
    }

    async inspectLayout(nodeIds?: string[]): Promise<object> {
        const snapshot = await this.session.inspect()
        const state = graph(snapshot)

        return canvasAgentLayoutFeedback(
            state,
            snapshot.canvasRevision,
            nodeIds,
            this.session.assessRoutes?.(state),
            true,
        )
    }

    async previewLayout(spec: CanvasAgentLayoutSpec): Promise<object> {
        const snapshot = await this.session.inspect()
        const state = graph(snapshot)
        const nodes = planCanvasAgentLayout(state, spec)
        const proposed = canvasAgentStateAfter(state, { nodes })
        const feedback = evaluateCanvasAgentLayout(
            state,
            proposed,
            snapshot.canvasRevision,
            this.session.assessRoutes,
        )

        return {
            revision: snapshot.canvasRevision,
            previewId: canvasAgentLayoutPreviewId(
                snapshot.workspaceId,
                snapshot.canvasRevision,
                spec,
            ),
            nodes: nodes.map(
                node => ({
                    nodeId: node.nodeId,
                    position: node.position,
                }),
            ),
            layout: feedback,
            canApply: feedback.violationCount === 0,
        }
    }

    async applyLayout(
        spec: CanvasAgentLayoutSpec,
        expectedRevision: number,
        previewId: string,
    ): Promise<object> {
        return await withCanvasAgentLeases(
            this.session,
            spec.nodeIds.map(nodeTarget),
            async leases => {
                const snapshot = await this.session.inspect()

                if (snapshot.canvasRevision !== expectedRevision)
                    throw new CanvasAgentLayoutPreviewError('CANVAS_LAYOUT_PREVIEW_STALE', snapshot.canvasRevision)

                if (canvasAgentLayoutPreviewId(
                    snapshot.workspaceId,
                    snapshot.canvasRevision,
                    spec,
                ) !== previewId)
                    throw new CanvasAgentLayoutPreviewError('CANVAS_LAYOUT_PREVIEW_MISMATCH', snapshot.canvasRevision)

                const state = graph(snapshot)
                const nodes = planCanvasAgentLayout(state, spec)
                const layout = this.assertLayout(
                    snapshot,
                    canvasAgentStateAfter(state, { nodes }),
                )
                let result: CanvasCollaborationSnapshot

                try {
                    result = await this.session.commit(
                        expectedRevision,
                        { nodes },
                        leases,
                    )
                } catch (error) {
                    if (
                        !(error instanceof Error)
                        || error.message !== 'STALE_CANVAS_STATE'
                    )
                        throw error

                    const latest = await this.session.inspect()

                    throw new CanvasAgentLayoutPreviewError('CANVAS_LAYOUT_PREVIEW_STALE', latest.canvasRevision)
                }

                return {
                    revision: result.canvasRevision,
                    nodes: nodes.map(
                        node => ({
                            nodeId: node.nodeId,
                            position: node.position,
                        }),
                    ),
                    layout: {
                        ...layout,
                        revision: result.canvasRevision,
                    },
                }
            },
        )
    }

    async inspect(): Promise<object> {
        const snapshot = await this.session.inspect()
        const state = graph(snapshot)
        const assetIds = [...new Set(
            state.nodes.flatMap(
                node => 'assetId' in node
                    && node.assetId
                    ? [node.assetId]
                    : [],
            ),
        )]
        const assets = await Promise.allSettled(
            assetIds.map(id => this.session.readAsset(id)),
        )

        const viewers = new Map<string, CanvasCollaborationActor>()

        for (const actor of snapshot.actors) {
            if (
                actor.kind !== 'human'
                || !actor.viewerId
            )
                continue

            const current = viewers.get(actor.viewerId)
            viewers.set(actor.viewerId, current ? resolveCanvasViewerActor([current, actor], actor.viewerId)! : actor)
        }

        return {
            actorId: snapshot.actorId,
            revision: snapshot.canvasRevision,
            camera: this.camera(snapshot),
            nodes: state.nodes,
            layout: this.layoutFeedback(state, snapshot.canvasRevision),
            assets: assets.flatMap(
                result => result.status === 'fulfilled' ? [{
                    assetId: result.value.assetId,
                    title: result.value.title,
                    revision: result.value.revision,
                    documentRoles: Object.keys(result.value.documents),
                }] : [],
            ),
            connections: state.edges,
            viewers: [...viewers].map(
                ([viewerId, {
                    actorId,
                    name,
                }]) => ({
                    viewerId,
                    actorId,
                    name,
                }),
            ),
            actors: snapshot.actors,
            ownership: snapshot.ownership,
            queue: snapshot.queue,
        }
    }

    async presence(presence: CanvasCollaborationPresence): Promise<object> {
        const state = graph(await this.session.inspect())

        for (const nodeId of presence.selection?.nodeIds ?? [])
            nodeById(state, nodeId)

        for (const edgeId of presence.selection?.edgeIds ?? [])
            if (!state.edges.some(edge => edge.edgeId === edgeId))
                throw new Error('CANVAS_EDGE_NOT_FOUND')

        if (presence.menu?.nodeId)
            nodeById(state, presence.menu.nodeId)

        if (
            presence.menu?.edgeId
            && !state.edges.some(edge => edge.edgeId === presence.menu?.edgeId)
        )
            throw new Error('CANVAS_EDGE_NOT_FOUND')

        for (const nodeId of presence.panel?.contextNodeIds ?? [])
            nodeById(state, nodeId)

        if (presence.panel?.detailsTarget)
            nodeById(state, presence.panel.detailsTarget.nodeId)

        if (presence.playback) {
            const media = nodeById(state, presence.playback.nodeId)

            if (
                media.type !== 'video'
                && media.type !== 'audio'
            )
                throw new Error('CANVAS_MEDIA_KIND_MISMATCH')
        }

        if (presence.caret?.nodeId)
            nodeById(state, presence.caret.nodeId)

        const snapshot = await this.session.updatePresence(presence)

        return { actor: snapshot.actors.find(actor => actor.actorId === snapshot.actorId) }
    }

    async navigate(edit: CanvasCameraEdit): Promise<object> {
        const snapshot = await this.session.inspect()
        const state = graph(snapshot)
        const camera = this.camera(snapshot)
        let center = edit.center ?? camera

        if (edit.focusNodeId) {
            const node = nodeById(state, edit.focusNodeId)
            const position = worldPosition(node, id => nodeById(state, id))
            center = {
                x: position.x + node.dimensions.width / 2,
                y: position.y + node.dimensions.height / 2,
            }
        }

        return await this.presence({
            camera: {
                x: center.x + (edit.offset?.x ?? 0),
                y: center.y + (edit.offset?.y ?? 0),
                zoom: edit.zoom ?? camera.zoom,
            },
        })
    }

    async follow(actorId: string | null): Promise<object> {
        const snapshot = await this.session.follow(actorId)

        return { actor: snapshot.actors.find(actor => actor.actorId === snapshot.actorId) }
    }

    async editGeometry(patches: CanvasNodePatch[]): Promise<object> {
        if (new Set(
            patches.map(patch => patch.nodeId),
        ).size !== patches.length)
            throw new Error('CANVAS_NODE_PATCH_DUPLICATE')

        return await withCanvasAgentLeases(
            this.session,
            patches.map(patch => nodeTarget(patch.nodeId)),
            async leases => {
                const snapshot = await this.session.inspect()
                const state = graph(snapshot)

                for (const patch of patches) {
                    const node = nodeById(state, patch.nodeId)
                    const parent = patch.parentId ? nodeById(state, patch.parentId) : undefined

                    if (
                        isCanvasLayoutServerOwned(node)
                        || (parent && isCanvasLayoutServerOwned(parent))
                        || (patch.parentId !== undefined && ['branchOrigin', 'branchFork', 'branchLine'].includes(node.type))
                    )
                        throw new Error('CANVAS_LAYOUT_SERVER_OWNED')
                }

                const nodes = proposeGeometry(state, patches)
                const patchById = new Map(
                    nodes.map(node => [node.nodeId, node]),
                )
                const proposed = canvasAgentStateAfter(state, { nodes })
                const layout = this.assertLayout(snapshot, proposed)
                const geometry = nodes.map(
                    node => ({
                        nodeId: node.nodeId,
                        ...worldPosition(node, id => nodeById(proposed, id)),
                        ...node.dimensions,
                    }),
                )
                await this.session.updatePresence({ geometry })

                try {
                    const result = await this.session.commit(
                        snapshot.canvasRevision,
                        { nodes },
                        leases,
                    )

                    return {
                        revision: result.canvasRevision,
                        layout: {
                            ...layout,
                            revision: result.canvasRevision,
                        },
                        nodes: (result.canvasState ?? proposed).nodes.filter(node => patchById.has(node.nodeId)).map(
                            node => ({
                                nodeId: node.nodeId,
                                position: node.position,
                                dimensions: node.dimensions,
                                parentId: node.parentId,
                            }),
                        ),
                    }
                } finally {
                    await Promise.allSettled([this.session.updatePresence({ geometry: [] })])
                }
            },
        )
    }

    async editConnection(edit: CanvasConnectionEdit): Promise<object> {
        const edgeId = edit.action === 'connect'
            ? uuidv5(`edge:${this.session.requestId}`, uuidv5.URL)
            : edit.edgeId!

        return await withCanvasAgentLeases(
            this.session,
            [edgeTarget(edgeId)],
            async leases => {
                for (let attempt = 1; ; attempt += 1) {
                    const snapshot = await this.session.inspect()
                    const state = graph(snapshot)
                    const existing = state.edges.find(edge => edge.edgeId === edgeId)

                    const endpoints = [edit.sourceNodeId, edit.targetNodeId, existing?.sourceNodeId, existing?.targetNodeId]

                    if (state.nodes.some(node => endpoints.includes(node.nodeId) && isCanvasLayoutServerOwned(node)))
                        throw new Error('CANVAS_LAYOUT_SERVER_OWNED')

                    if (
                        edit.action !== 'connect'
                        && !existing
                    )
                        throw new Error('CANVAS_EDGE_NOT_FOUND')

                    let changes: CanvasCollaborationChanges
                    let edge: WorkspaceEdge | undefined

                    if (edit.action === 'disconnect')
                        changes = { removedEdgeIds: [edgeId] }
                    else {
                        const sourceNodeId = edit.sourceNodeId ?? existing!.sourceNodeId
                        const targetNodeId = edit.targetNodeId ?? existing!.targetNodeId
                        nodeById(state, sourceNodeId)
                        nodeById(state, targetNodeId)

                        if (sourceNodeId === targetNodeId)
                            throw new Error('CANVAS_EDGE_SELF_CONNECTION')

                        edge = {
                            ...existing,
                            edgeId,
                            sourceNodeId,
                            targetNodeId,
                            ...(edit.sourceHandle === undefined ? {} : { sourceHandle: edit.sourceHandle }),
                            ...(edit.targetHandle === undefined ? {} : { targetHandle: edit.targetHandle }),
                            ...(edit.sourcePortId === undefined ? {} : { sourcePortId: edit.sourcePortId }),
                            ...(edit.targetPortId === undefined ? {} : { targetPortId: edit.targetPortId }),
                            ...(edit.sourceT === undefined ? {} : { sourceT: edit.sourceT }),
                            ...(edit.targetT === undefined ? {} : { targetT: edit.targetT }),
                            ...(edit.pathType === undefined ? {} : { pathType: edit.pathType }),
                        }
                        changes = { edges: [edge] }
                    }

                    await validateCanvasCompositionChanges(
                        state,
                        canvasAgentStateAfter(state, changes),
                        this.session.compositions,
                    )

                    this.session.signal.throwIfAborted()
                    const layout = this.assertLayout(
                        snapshot,
                        canvasAgentStateAfter(state, changes),
                    )

                    try {
                        const result = await this.session.commit(
                            snapshot.canvasRevision,
                            changes,
                            leases,
                        )

                        return {
                            edgeId,
                            ...(edge ? { edge } : { removed: true }),
                            revision: result.canvasRevision,
                            layout: {
                                ...layout,
                                revision: result.canvasRevision,
                            },
                        }
                    } catch (error) {
                        await waitForCanvasCommitRetry(
                            error,
                            attempt,
                            this.session.signal,
                        )
                    }
                }
            },
        )
    }

    async importMedia(
        url: string,
        placement: CanvasPlacement,
    ): Promise<object> {
        const imported = await this.session.preparePublicMedia(url)

        return await this.place(placement, { imported })
    }

    async place(
        placement: CanvasPlacement,
        source: {
            title: string
            content?: string
        } | { assetId: string } | { sourceNodeId: string } | { shape: CanvasShapeConfiguration } | { imported: CanvasAgentPreparedImport } | { composition: CompositionInstance } | { chart: ChartSpec },
    ): Promise<object> {
        const nodeId = `node-${uuidv5(`node:${this.session.requestId}`, uuidv5.URL)}`

        return await withCanvasAgentLeases(
            this.session,
            [nodeTarget(nodeId), ...('imported' in source ? [assetTarget(source.imported.asset.assetId)] : [])],
            async leases => {
                const snapshot = await this.session.inspect()
                const state = graph(snapshot)
                const existing = state.nodes.find(node => node.nodeId === nodeId)

                if (existing)
                    return {
                        nodeId,
                        ...(existing.type === 'shape'
                            || existing.type === 'composition'
                            || existing.type === 'chart'
                            ? { node: existing }
                            : { assetId: assetOf(existing) }),
                        revision: snapshot.canvasRevision,
                        layout: this.layoutFeedback(state, snapshot.canvasRevision),
                    }

                const sourceNode = 'sourceNodeId' in source ? nodeById(state, source.sourceNodeId) : undefined
                const chart = 'chart' in source
                    ? readAgentChart(source.chart)
                    : sourceNode?.type === 'chart'
                        ? sourceNode.chart
                        : undefined

                if (chart)
                    return await this.placeGraphNode(
                        nodeId,
                        {
                            type: 'chart',
                            chart,
                        },
                        placement,
                        placement.dimensions ?? sourceNode?.dimensions ?? {
                            width: 480,
                            height: 320,
                        },
                        snapshot,
                        leases,
                    )

                const composition = 'composition' in source
                    ? source.composition
                    : sourceNode?.type === 'composition'
                        ? sourceNode.composition
                        : undefined

                if (composition) {
                    const manifest = await compositionAccess(this.session).resolve(composition.pin)

                    return await this.placeGraphNode(
                        nodeId,
                        {
                            type: 'composition',
                            composition: {
                                ...composition,
                                configuration: resolveCompositionConfiguration(manifest, composition.configuration),
                            },
                        },
                        placement,
                        placement.dimensions ?? sourceNode?.dimensions ?? {
                            width: 320,
                            height: 260,
                        },
                        snapshot,
                        leases,
                    )
                }

                const shape = 'shape' in source
                    ? readCanvasShapeConfiguration(source.shape)
                    : sourceNode?.type === 'shape'
                        ? shapeConfiguration(sourceNode)
                        : undefined

                if (shape)
                    return await this.placeGraphNode(
                        nodeId,
                        {
                            type: 'shape',
                            ...shape,
                        },
                        placement,
                        placement.dimensions ?? sourceNode?.dimensions ?? { ...CANVAS_SHAPE_DEFAULT_DIMENSIONS[shape.shape] },
                        snapshot,
                        leases,
                    )

                const center = this.placementCenter(snapshot, placement.parentId)
                const cover = {
                    ...placement,
                    position: placement.position ?? center,
                }
                const assetId = 'title' in source
                    ? uuidv5(`asset:${this.session.requestId}`, uuidv5.URL)
                    : 'assetId' in source
                        ? source.assetId
                        : 'imported' in source
                            ? source.imported.asset.assetId
                            : assetOf(sourceNode!)
                const node: CanvasNode = 'title' in source ? {
                    nodeId,
                    type: 'document',
                    assetId,
                    position: cover.position,
                    dimensions: cover.dimensions ?? {
                        width: 400,
                        height: 350,
                    },
                    ...(placement.parentId ? { parentId: placement.parentId } : {}),
                } : placementNode(
                    'imported' in source ? source.imported.asset : await this.session.readAsset(assetId),
                    nodeId,
                    cover,
                )

                if (!placement.position)
                    node.position = {
                        x: center.x - node.dimensions.width / 2,
                        y: center.y - node.dimensions.height / 2,
                    }

                if (!placement.position)
                    node.position = findCanvasAgentInsertion(state, node)

                const proposed = canvasAgentStateAfter(state, { nodes: [node] })
                const layout = this.assertLayout(snapshot, proposed)

                const mutation = {
                    node,
                    state: proposed,
                    revision: snapshot.canvasRevision,
                    leases,
                }

                if ('title' in source)
                    await this.session.createDocument(
                        mutation,
                        source.title,
                        createCanvasDocumentContent(source.content),
                    )
                else if (
                    'imported' in source
                    && source.imported.create
                )
                    await source.imported.create(mutation)
                else
                    await this.session.attachAsset(mutation)

                const latest = await this.session.inspect()

                return {
                    nodeId,
                    assetId,
                    revision: latest.canvasRevision,
                    layout: latest.canvasState
                        ? this.layoutFeedback(latest.canvasState, latest.canvasRevision)
                        : {
                            ...layout,
                            revision: latest.canvasRevision,
                        },
                }
            },
        )
    }

    private placementCenter(
        snapshot: CanvasCollaborationSnapshot,
        parentId: string | undefined,
    ): CanvasNodePosition {
        const camera = this.camera(snapshot)

        if (!parentId)
            return camera

        const state = graph(snapshot)
        const group = nodeById(state, parentId)

        if (isCanvasLayoutServerOwned(group))
            throw new Error('CANVAS_LAYOUT_SERVER_OWNED')

        const parent = worldPosition(group, id => nodeById(state, id))

        return {
            x: camera.x - parent.x,
            y: camera.y - parent.y,
        }
    }

    // A native node lives entirely in the canvas, so placing it is one graph commit
    // with no Asset write.
    private async placeGraphNode(
        nodeId: string,
        content: ({ type: 'shape' } & CanvasShapeConfiguration) | Pick<CompositionCanvasNode, 'type' | 'composition'> | Pick<ChartCanvasNode, 'type' | 'chart'>,
        placement: CanvasPlacement,
        dimensions: CanvasNodeDimensions,
        initialSnapshot: CanvasCollaborationSnapshot,
        leases: CanvasCollaborationLease[],
    ): Promise<object> {
        let snapshot = initialSnapshot

        for (let attempt = 1; ; attempt += 1) {
            const state = graph(snapshot)
            const existing = state.nodes.find(node => node.nodeId === nodeId)

            if (existing)
                return {
                    nodeId,
                    node: existing,
                    revision: snapshot.canvasRevision,
                    layout: this.layoutFeedback(state, snapshot.canvasRevision),
                }

            const center = this.placementCenter(snapshot, placement.parentId)
            const node: ShapeCanvasNode | CompositionCanvasNode | ChartCanvasNode = {
                nodeId,
                ...content,
                position: placement.position ?? {
                    x: center.x - dimensions.width / 2,
                    y: center.y - dimensions.height / 2,
                },
                dimensions,
                ...(placement.parentId ? { parentId: placement.parentId } : {}),
            }

            if (!placement.position)
                node.position = findCanvasAgentInsertion(state, node)

            await validateCanvasCompositionChanges(
                state,
                canvasAgentStateAfter(state, { nodes: [node] }),
                this.session.compositions,
            )

            const layout = this.assertLayout(
                snapshot,
                canvasAgentStateAfter(state, { nodes: [node] }),
            )

            this.session.signal.throwIfAborted()

            try {
                const result = await this.session.commit(
                    snapshot.canvasRevision,
                    { nodes: [node] },
                    leases,
                )

                return {
                    nodeId,
                    node,
                    revision: result.canvasRevision,
                    layout: {
                        ...layout,
                        revision: result.canvasRevision,
                    },
                }
            } catch (error) {
                await waitForCanvasCommitRetry(
                    error,
                    attempt,
                    this.session.signal,
                )
                snapshot = await this.session.inspect()
            }
        }
    }

    async configure(
        nodeId: string,
        patch: CanvasShapePatch & {
            chart?: ChartSpec
            configuration?: Record<string, unknown>
            pin?: CompositionPin
            deploymentId?: string | null
            repair?: boolean
        },
    ): Promise<object> {
        return await withCanvasAgentLeases(
            this.session,
            [nodeTarget(nodeId)],
            async leases => {
                const snapshot = await this.session.inspect()
                const node = nodeById(
                    graph(snapshot),
                    nodeId,
                )

                if (
                    node.type !== 'shape'
                    && node.type !== 'composition'
                    && node.type !== 'chart'
                )
                    throw new Error('CANVAS_NODE_NOT_CONFIGURABLE')

                let configured: ShapeCanvasNode | CompositionCanvasNode | ChartCanvasNode

                if (node.type === 'chart') {
                    if (
                        !patch.chart
                        || patch.repair
                    )
                        throw new Error('CANVAS_CHART_INVALID')

                    configured = {
                        ...node,
                        chart: readAgentChart(patch.chart),
                    }
                } else if (patch.chart)
                    throw new Error('CANVAS_NODE_NOT_CONFIGURABLE')
                else if (node.type === 'composition') {
                    if (
                        patch.repair
                        && (!patch.pin || !patch.configuration)
                    )
                        throw new Error('INVALID_CANVAS_COMPOSITION_REPAIR')

                    const pin = patch.pin ?? node.composition.pin
                    const manifest = await compositionAccess(this.session).resolve(pin)
                    configured = {
                        ...node,
                        composition: {
                            ...node.composition,
                            pin,
                            configuration: resolveCompositionConfiguration(
                                manifest,
                                patch.repair ? patch.configuration! : {
                                    ...node.composition.configuration,
                                    ...patch.configuration,
                                },
                            ),
                            ...(patch.deploymentId === undefined ? {} : { deploymentId: patch.deploymentId ?? undefined }),
                        },
                    }
                } else {
                    if (patch.repair)
                        throw new Error('INVALID_CANVAS_COMPOSITION_REPAIR')

                    configured = configureShape(node, patch)
                }

                await validateCanvasCompositionChanges(
                    graph(snapshot),
                    canvasAgentStateAfter(
                        graph(snapshot),
                        { nodes: [configured] },
                    ),
                    this.session.compositions,
                    patch.repair ? [nodeId] : [],
                )

                if (
                    node.type === 'composition'
                    && configured.type === 'composition'
                    && compositionPinKey(node.composition.pin) !== compositionPinKey(configured.composition.pin)
                ) {
                    const access = compositionAccess(this.session)

                    if (
                        !access.authorizeUpgrade
                        || !access.setUpgradePolicyRevision
                    )
                        throw new Error('CANVAS_COMPOSITION_UPGRADE_REVIEW_REQUIRED')

                    await access.authorizeUpgrade({
                        current: node.composition.pin,
                        candidate: configured.composition.pin,
                        nodeId,
                        configuration: configured.composition.configuration,
                        ...(patch.repair ? { repair: true } : {}),
                        connections: compositionConnections(
                            graph(snapshot),
                            nodeId,
                        ),
                    })
                }

                const layout = this.assertLayout(
                    snapshot,
                    canvasAgentStateAfter(
                        graph(snapshot),
                        { nodes: [configured] },
                    ),
                )
                const result = await this.session.commit(
                    snapshot.canvasRevision,
                    {
                        nodes: [configured],
                        ...(patch.repair ? { compositionRepairNodeIds: [nodeId] } : {}),
                    },
                    leases,
                )

                return {
                    nodeId,
                    node: result.canvasState?.nodes.find(item => item.nodeId === nodeId),
                    revision: result.canvasRevision,
                    layout: {
                        ...layout,
                        revision: result.canvasRevision,
                    },
                }
            },
        )
    }

    async remove(nodeId: string): Promise<object> {
        const initial = graph(await this.session.inspect())

        if (!initial.nodes.some(node => node.nodeId === nodeId))
            return {
                nodeId,
                removed: true,
            }

        const initialPlan = await this.session.prepareManagedRemoval(
            initial,
            nodeById(initial, nodeId),
        )

        if (initialPlan?.requiresAtomicLayoutReview)
            throw new Error('CANVAS_ATOMIC_LAYOUT_REVIEW_UNAVAILABLE')

        const initialTargets = [...this.removalTargets(initial, nodeId), ...(initialPlan?.targets ?? [])]

        return await withCanvasAgentLeases(
            this.session,
            initialTargets,
            async leases => {
                const snapshot = await this.session.inspect()
                const state = graph(snapshot)
                const node = state.nodes.find(node => node.nodeId === nodeId)

                if (!node)
                    return {
                        nodeId,
                        removed: true,
                        revision: snapshot.canvasRevision,
                    }

                const plan = await this.session.prepareManagedRemoval(state, node)

                if (plan?.requiresAtomicLayoutReview)
                    throw new Error('CANVAS_ATOMIC_LAYOUT_REVIEW_UNAVAILABLE')

                if (plan) {
                    const removed = new Set(
                        plan.targets.filter(target => target.startsWith('node:')).map(target => target.slice('node:'.length)),
                    )

                    if (state.nodes.some(item => item.parentId && removed.has(item.parentId) && !removed.has(item.nodeId)))
                        throw new Error('CANVAS_GENERATION_HAS_GROUPED_CHILDREN')
                }

                const currentTargets = [...this.removalTargets(state, nodeId), ...plan?.targets ?? []]

                if (currentTargets.some(target => !initialTargets.includes(target)))
                    throw new Error('CANVAS_REMOVAL_NEIGHBORS_CHANGED')

                if (await plan?.execute(leases)) {
                    const latest = await this.session.inspect()

                    return {
                        nodeId,
                        removed: !graph(latest).nodes.some(item => item.nodeId === nodeId),
                        revision: latest.canvasRevision,
                        layout: this.layoutFeedback(
                            graph(latest),
                            latest.canvasRevision,
                        ),
                    }
                }

                if (isCanvasLayoutServerOwned(node))
                    throw new Error('CANVAS_LAYOUT_SERVER_OWNED')

                const children = state.nodes.filter(item => item.parentId === nodeId).map(item => {
                    const child = {
                        ...item,
                        position: worldPosition(item, id => nodeById(state, id)),
                    }
                    delete child.parentId

                    if (child.extent === 'parent')
                        delete child.extent

                    return child
                })
                const removedEdgeIds = state.edges.filter(edge => edge.sourceNodeId === nodeId || edge.targetNodeId === nodeId).map(
                    edge => edge.edgeId,
                )
                const changes = {
                    nodes: children,
                    removedNodeIds: [nodeId],
                    removedEdgeIds,
                }
                const proposed = canvasAgentStateAfter(state, changes)
                const layout = this.assertLayout(snapshot, proposed)

                if (
                    'assetId' in node
                    && node.assetId
                    && node.type !== 'operationStatus'
                ) {
                    await this.session.detachAsset({
                        node,
                        state: proposed,
                        revision: snapshot.canvasRevision,
                        leases,
                    })
                } else
                    await this.session.commit(
                        snapshot.canvasRevision,
                        changes,
                        leases,
                    )

                const latest = await this.session.inspect()

                return {
                    nodeId,
                    removed: true,
                    revision: latest.canvasRevision,
                    layout: {
                        ...layout,
                        revision: latest.canvasRevision,
                    },
                }
            },
        )
    }

    async rename(
        nodeId: string,
        title: string,
        expectedRevision: number,
    ): Promise<object> {
        const assetId = await this.nodeAssetId(nodeId)

        return await withCanvasAgentLeases(
            this.session,
            [assetTarget(assetId)],
            async leases => {
                if (await this.nodeAssetId(nodeId) !== assetId)
                    throw new Error('CANVAS_NODE_ASSET_CHANGED')

                const asset = await this.session.renameAsset(
                    assetId,
                    title,
                    expectedRevision,
                    leases[0]!,
                )

                return {
                    assetId,
                    title: asset.title,
                    revision: asset.revision,
                }
            },
        )
    }

    async readDocument(
        nodeId: string,
        role: CanvasAgentDocumentRole,
        passage?: {
            start: number
            count: number
            expectedVersion?: number
        },
    ): Promise<object> {
        const document = await this.session.readDocument(await this.nodeAssetId(nodeId), role)

        if (!passage)
            return document

        if (
            passage.expectedVersion !== undefined
            && passage.expectedVersion !== document.version
        )
            throw new Error('CANVAS_DOCUMENT_VERSION_CONFLICT')

        const blocks = 'content' in document.doc
            && Array.isArray(document.doc.content)
            ? document.doc.content
            : []
        const end = Math.min(passage.start + passage.count, blocks.length)

        return {
            version: document.version,
            start: passage.start,
            blocks: blocks.slice(passage.start, end),
            totalBlocks: blocks.length,
            ...(end < blocks.length ? { nextStart: end } : {}),
        }
    }

    async editDocument(
        nodeId: string,
        role: CanvasAgentDocumentRole,
        expectedVersion: number,
        edit: CanvasAgentDocumentEdit,
    ): Promise<object> {
        const assetId = await this.nodeAssetId(nodeId)

        return await withCanvasAgentLeases(
            this.session,
            [assetTarget(assetId)],
            async leases => {
                const state = graph(await this.session.inspect())

                if (assetOf(
                    nodeById(state, nodeId),
                ) !== assetId)
                    throw new Error('CANVAS_NODE_ASSET_CHANGED')

                const result = await this.session.editDocument(
                    assetId,
                    role,
                    expectedVersion,
                    engine => {
                        const prepared = prepareCanvasDocumentStep(engine, edit)

                        if (prepared)
                            validateDocumentChartSources(prepared, state.nodes)

                        return prepared
                    },
                    leases[0]!,
                )

                return {
                    assetId,
                    role,
                    version: result.version,
                }
            },
        )
    }

    private camera(snapshot: CanvasCollaborationSnapshot) {
        return (
            snapshot.actors.find(actor => actor.actorId === snapshot.actorId)?.camera ?? {
                x: 0,
                y: 0,
                zoom: 1,
            }
        )
    }

    private async nodeAssetId(nodeId: string): Promise<string> {
        return assetOf(
            nodeById(
                graph(await this.session.inspect()),
                nodeId,
            ),
        )
    }

    private removalTargets(
        state: CanvasState,
        nodeId: string,
    ): string[] {
        const targets = [nodeTarget(nodeId)]
        const node = nodeById(state, nodeId)

        if (
            'assetId' in node
            && node.assetId
            && node.type !== 'operationStatus'
        )
            targets.push(
                assetTarget(node.assetId),
            )

        for (const child of state.nodes)
            if (child.parentId === nodeId)
                targets.push(
                    nodeTarget(child.nodeId),
                )

        for (const edge of state.edges)
            if (
                edge.sourceNodeId === nodeId
                || edge.targetNodeId === nodeId
            )
                targets.push(
                    edgeTarget(edge.edgeId),
                )

        return targets
    }
}
