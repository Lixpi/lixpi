import {
    type InstructionSkillStorage,
} from '../../../backend/instruction-skill.ts'
import {
    createWorkspaceCanvasSkillPackage,
    WORKSPACE_CANVAS_SKILL_ID,
    WORKSPACE_CANVAS_TAGS,
} from '../skills/canvas/index.ts'
import {
    type CapabilityModuleDefinition,
} from '../../../backend/capability-module.ts'
import {
    createCanvasAgentTools,
    WORKSPACE_CANVAS_OPERATION,
} from './canvas-agent-tools.ts'
import {
    createCanvasHandoffAgentTools,
    type CanvasHandoffAccess,
} from './handoff-tools.ts'
import { createCanvasComposerAgentTools } from './canvas-composer-tools.ts'
import {
    createChartCatalogTool,
    type ChartRegistrySource,
} from './chart-agent-catalog.ts'
import {
    type CanvasComposerAccess,
} from './canvas-composer-ports.ts'
import {
    createCanvasGenerationRecoveryTools,
    type CanvasGenerationRecoveryAccess,
} from './canvas-generation-recovery-tools.ts'
import { createExtendedCanvasAgentTools } from './canvas-extended-agent-tools.ts'
import {
    type CanvasExtendedAccess,
} from './canvas-extended-agent-ports.ts'
import {
    type CanvasAgentAccess,
} from './canvas-agent-ports.ts'
import {
    createCanvasImageTool,
    type CanvasImageCaptureAccess,
} from './canvas-image-tool.ts'

export { validateCanvasCompositionChanges } from './canvas-agent-operations.ts'
import {
    createCompositionTools,
    withCompositionUpgrades,
    type CompositionAccess,
} from './composition-tools.ts'
import {
    createRuntime,
    createRuntimeTools,
    type CompositionRuntimeAccess,
    type CompositionRuntimePorts,
} from './composition-runtime.ts'

export const createWorkspaceCanvasModule = (
    access: CanvasAgentAccess,
    storage: InstructionSkillStorage,
    extended?: CanvasExtendedAccess,
    handoff?: CanvasHandoffAccess,
    composer?: CanvasComposerAccess,
    recovery?: CanvasGenerationRecoveryAccess,
    capture?: CanvasImageCaptureAccess,
    compositions?: CompositionAccess,
    runtime?: CompositionRuntimeAccess,
    charts?: ChartRegistrySource,
): CapabilityModuleDefinition => ({
    extensions: {
        runtime: (ports: CompositionRuntimePorts) => createRuntime(ports),
    },
    moduleId: 'workspace-canvas',
    name: 'Workspace Canvas',
    normalizedName: 'workspace canvas',
    summary: 'Inspect and interact with the active shared workspace canvas.',
    tags: WORKSPACE_CANVAS_TAGS,
    descriptionSheet: {
        purpose: 'Move around the workspace canvas, inspect its shared state and edit the layout, connections and content.',
        expectedInputs: [{
            name: 'Canvas action',
            requirement: 'required',
            accepts: ['prompt'],
            description: 'Describe the view, placement, connection or document to inspect or change.',
        }],
        bestResults: ['Name the target and describe the intended change.'],
        limitations: ['Editing requires current workspace access and an available target.'],
        executionCharacteristics: {
            cost: 'low',
            latency: 'low',
            summary: 'Canvas changes appear as they are committed. An occupied target waits in the edit queue.',
        },
    },
    entry: {
        kind: 'skill',
        capabilityId: WORKSPACE_CANVAS_SKILL_ID,
    },
    operationFamilies: [{
        family: WORKSPACE_CANVAS_OPERATION,
        description: 'Interact with the current workspace canvas and its shared nodes, connections, documents and participant presence.',
        operationKeys: ['canvas.interact'],
    }],
    tools: [],
    skills: [createWorkspaceCanvasSkillPackage(storage)],
    agentEntries: [
        createChartCatalogTool(charts),
        ...createCanvasAgentTools(compositions ? withCompositionUpgrades(access, compositions) : access),
        ...compositions ? createCompositionTools(compositions) : [],
        ...runtime ? createRuntimeTools(runtime) : [],
        ...extended ? createExtendedCanvasAgentTools(access, extended) : [],
        ...handoff ? createCanvasHandoffAgentTools(handoff) : [],
        ...composer ? createCanvasComposerAgentTools(composer) : [],
        ...recovery ? createCanvasGenerationRecoveryTools(access, recovery) : [],
        ...capture ? [createCanvasImageTool(capture)] : [],
    ],
})
