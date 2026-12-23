import {
    type CanvasNode,
    type DocumentCanvasNode,
    type CapabilityArtifactCanvasNode,
    type OperationStatusCanvasNode,
    type BranchOriginCanvasNode,
    type BranchForkCanvasNode,
    type BranchLineCanvasNode,
} from '@lixpi/constants'
import {
    type WorkspaceNodeShells,
} from './workspace-node-shells.ts'
import {
    type WorkspaceDomNodeView,
} from './workspace-node-registry.ts'
import { WorkspaceShapeNode } from './workspace-shape-node.ts'
import { WorkspaceChartNode } from './workspace-chart-node.ts'
import {
    WorkspaceCompositionNode,
    type WorkspaceCompositionRuntimePort,
} from './workspace-composition-node.ts'
import {
    type CompositionManifest,
    type CompositionPin,
} from '@lixpi/svg-shapes-library/compositions'

type BranchMarker = BranchOriginCanvasNode | BranchForkCanvasNode | BranchLineCanvasNode
export type WorkspaceDomNodesOptions = {
    shells: WorkspaceNodeShells
    readNodes?: () => readonly CanvasNode[]
    resolveComposition?: (
        pin: CompositionPin,
        signal?: AbortSignal,
    ) => Promise<CompositionManifest>
    compositionRuntime?: WorkspaceCompositionRuntimePort
    document: (node: DocumentCanvasNode) => HTMLElement
    capability: (node: CapabilityArtifactCanvasNode) => HTMLElement
    operation: (node: OperationStatusCanvasNode) => HTMLElement
    branch: (node: BranchMarker) => HTMLElement
    updateBranch: (
        node: BranchMarker,
        element: HTMLElement,
    ) => void
}

// DOM factories supply content; the scene owns insertion, geometry and removal.
// Retaining document and Capability views keeps their editor leases alive.
export class WorkspaceDomNodes {
    constructor(private readonly options: WorkspaceDomNodesOptions) {}

    mount(node: CanvasNode): WorkspaceDomNodeView {
        return new WorkspaceDomNode(node, this.options)
    }
}

class WorkspaceDomNode implements WorkspaceDomNodeView {
    element: HTMLElement
    private destroyed = false
    private shape: WorkspaceShapeNode | null = null
    private chart: WorkspaceChartNode | null = null
    private composition: WorkspaceCompositionNode | null = null

    constructor(
        private node: CanvasNode,
        private readonly options: WorkspaceDomNodesOptions,
    ) {
        try {
            this.element = this.create(node)
        } catch (error) {
            options.shells.remove(node.nodeId)

            throw error
        }
    }

    private create(node: CanvasNode): HTMLElement {
        if (node.type === 'document')
            return this.options.document(node)

        if (node.type === 'capabilityArtifact')
            return this.options.capability(node)

        if (node.type === 'operationStatus')
            return this.options.operation(node)

        if (
            node.type === 'branchOrigin'
            || node.type === 'branchFork'
            || node.type === 'branchLine'
        )
            return this.options.branch(node)

        if (node.type === 'shape') {
            this.shape = new WorkspaceShapeNode(node, this.options.shells)

            return this.shape.element
        }

        if (node.type === 'chart') {
            this.chart = new WorkspaceChartNode(
                node,
                this.options.shells,
                this.options.readNodes ?? (() => []),
            )

            return this.chart.element
        }

        if (node.type === 'composition') {
            this.composition = new WorkspaceCompositionNode(
                node,
                this.options.shells,
                this.options.resolveComposition,
                this.options.compositionRuntime,
            )

            return this.composition.element
        }

        return this.options.shells.createMedia(node)
    }

    update(node: CanvasNode): void {
        if (this.destroyed)
            return

        const previous = this.node
        this.node = node

        if (
            node.type === 'branchOrigin'
            || node.type === 'branchFork'
            || node.type === 'branchLine'
        )
            this.options.updateBranch(node, this.element)
        else if (
            node.type === 'shape'
            && this.shape
        )
            this.shape.update(node)
        else if (
            node.type === 'chart'
            && this.chart
        )
            this.chart.update(node)
        else if (
            node.type === 'composition'
            && this.composition
        )
            this.composition.update(node)
        else if (this.needsReplacement(previous, node))
            this.element = this.options.shells.replace(node.nodeId, () => this.create(node))
        else if ('assetId' in node)
            this.element.dataset.assetId = node.assetId
    }

    private needsReplacement(
        previous: CanvasNode,
        node: CanvasNode,
    ): boolean {
        if (
            node.type === 'document'
            || node.type === 'capabilityArtifact'
        )
            return !('assetId' in previous) || previous.assetId !== node.assetId

        if (node.type !== 'operationStatus')
            return false

        const {
            position: _position,
            dimensions: _dimensions,
            parentId: _parentId,
            ...content
        } = node
        const {
            position: _previousPosition,
            dimensions: _previousDimensions,
            parentId: _previousParentId,
            ...previousContent
        } = previous

        return JSON.stringify(content) !== JSON.stringify(previousContent)
    }

    destroy(): void {
        if (this.destroyed)
            return

        this.destroyed = true
        this.composition?.destroy()
        this.options.shells.remove(this.node.nodeId)
    }
}
