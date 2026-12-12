// Connector / Infographics System
// Shared path math and data shapes for drawing connections between visual nodes.

export {
    computePath,
    computeLabelPosition,
    applyOffset,
} from '../../shared/connectors/paths/index.ts'
export * from './connector-renderer.ts'
export * from './connector-label-layout.ts'
export * from './automatic-ports.ts'
export * from './connector-datum.ts'
export * from './connector-sides.ts'
export * from './connector-spread.ts'
export * from './floating-edge-plan.ts'
export * from './floating-endpoint-motion.ts'
export * from './connection-types.ts'
export * from './connection-manager.ts'

export type {
    AnchorPosition,
    PathType,
    MarkerType,
    EdgeAnchor,
    EdgeConfig,
    NodeContent,
    NodeConfig,
    NodeShape,
    NodeAnchorOverride,
    ComputedPath,
} from '../../shared/connectors/path-types.ts'
