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
import {
    createWorkspaceArtifactTools,
    scopeCanvasTools,
    type WorkspaceArtifactToolPorts,
} from './workspace-artifact-tools.ts'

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
    artifacts?: WorkspaceArtifactToolPorts,
): CapabilityModuleDefinition => ({
    extensions: {
        runtime: (ports: CompositionRuntimePorts) => createRuntime(ports),
    },
    moduleId: 'workspace-canvas',
    name: 'Workspace Canvas',
    normalizedName: 'workspace canvas',
    summary: 'Find and edit the workspace’s shared canvases and standalone documents.',
    tags: WORKSPACE_CANVAS_TAGS,
    descriptionSheet: {
        purpose: 'Find named canvases and documents, inspect their content or make authorized changes.',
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
        description: 'Work with named canvases, standalone documents, shared nodes, connections and canvas participant presence.',
        operationKeys: ['canvas.interact'],
    }],
    tools: [],
    skills: [createWorkspaceCanvasSkillPackage(storage)],
    agentEntries: [
        createChartCatalogTool(charts),
        ...artifacts ? createWorkspaceArtifactTools(artifacts) : [],
        ...bindCanvasTools(
            createCanvasAgentTools(compositions ? withCompositionUpgrades(access, compositions) : access),
            artifacts,
        ),
        ...compositions ? createCompositionTools(compositions) : [],
        ...runtime ? createRuntimeTools(runtime) : [],
        ...extended ? bindCanvasTools(
            createExtendedCanvasAgentTools(access, extended),
            artifacts,
        ) : [],
        ...handoff ? createCanvasHandoffAgentTools(handoff) : [],
        ...composer ? createCanvasComposerAgentTools(composer) : [],
        ...recovery ? bindCanvasTools(
            createCanvasGenerationRecoveryTools(access, recovery),
            artifacts,
        ) : [],
        ...capture ? bindCanvasTools([createCanvasImageTool(capture)], artifacts) : [],
    ],
})

const bindCanvasTools = (
    entries: Parameters<typeof scopeCanvasTools>[0],
    ports: WorkspaceArtifactToolPorts | undefined,
) => (ports ? scopeCanvasTools(entries, ports) : entries)
