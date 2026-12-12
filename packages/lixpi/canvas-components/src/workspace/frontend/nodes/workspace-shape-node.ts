import {
    type ShapeCanvasNode,
} from '@lixpi/constants'
import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import {
    type CanvasBasicNodeAppearance,
} from '@lixpi/canvas-components/nodes/basic'
import {
    type WorkspaceNodeElements,
    type WorkspaceNodeShells,
} from './workspace-node-shells.ts'

// Shapes can be resized well below the document minimum.
export const WORKSPACE_SHAPE_NODE_MIN_SIZE = 24

// Stored shape configuration is already a basic node appearance: an absent
// field keeps the theme, null removes that part.
export const getWorkspaceShapeAppearance = (node: ShapeCanvasNode): CanvasBasicNodeAppearance => ({
    shape: node.shape,
    ...node.style,
    ...(node.textColor === undefined ? {} : { textColor: node.textColor }),
})

// Draws a shape node as a basic node frame on its shell. The label is plain
// text, so stored markup is never parsed.
export class WorkspaceShapeNode {
    readonly element: HTMLElement
    private readonly elements: WorkspaceNodeElements
    private readonly label: HTMLElement

    constructor(
        node: ShapeCanvasNode,
        shells: WorkspaceNodeShells,
    ) {
        this.elements = shells.create(
            node,
            'workspace-shape-node',
            { shape: node.shape },
        )
        this.element = this.elements.nodeEl
        this.elements.dragOverlay.className = 'canvas-node-drag-overlay shape-drag-overlay nopan'
        const html = createDocumentHtml(this.element.ownerDocument)
        this.label = html`<span className="workspace-shape-node-text"></span>` as HTMLElement
        this.elements.frame.setContent([this.label])
        this.update(node)
    }

    update(node: ShapeCanvasNode): void {
        this.elements.frame.setAppearance(
            getWorkspaceShapeAppearance(node),
        )
        this.element.dataset.shape = node.shape
        this.label.textContent = node.text ?? ''
        this.label.hidden = !node.text
    }
}
