import {
    type CanvasEngineRect,
} from '../geometry/index.ts'
import {
    type CanvasPort,
} from '../scene/types.ts'

export type FacingConnectorSide = CanvasPort['direction']
export type FacingConnectorSides = {
    source: FacingConnectorSide
    target: FacingConnectorSide
}

// Picks the sides of two rectangles that face each other along the axis with
// the larger center offset. Graph-layout relations and workspace connectors
// share this rule, so a stacked diagram runs top to bottom in both.
export const getFacingConnectorSides = (
    source: CanvasEngineRect,
    target: CanvasEngineRect,
): FacingConnectorSides => {
    const dx = target.x + target.width / 2 - source.x - source.width / 2
    const dy = target.y + target.height / 2 - source.y - source.height / 2

    if (Math.abs(dy) > Math.abs(dx))
        return dy < 0
            ? {
                source: 'top',
                target: 'bottom',
            }
            : {
                source: 'bottom',
                target: 'top',
            }

    return dx < 0
        ? {
            source: 'left',
            target: 'right',
        }
        : {
            source: 'right',
            target: 'left',
        }
}
