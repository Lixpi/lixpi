import {
    createInstructionSkillPackage,
    type InstructionSkillStorage,
} from '../../../../backend/instruction-skill.ts'

export const WORKSPACE_CANVAS_SKILL_ID = 'global.workspace-canvas'
export const WORKSPACE_CANVAS_TAGS = ['canvas', 'workspace', 'collaboration', 'editing']

export const createWorkspaceCanvasSkillPackage = (storage: InstructionSkillStorage) =>
    createInstructionSkillPackage(
        {
            capabilityId: WORKSPACE_CANVAS_SKILL_ID,
            name: 'Workspace Canvas',
            description: 'Find and work with named canvases and standalone documents in the workspace.',
            summary: 'Workspace artifact discovery, canvas editing, document revisions and participant presence.',
            tags: WORKSPACE_CANVAS_TAGS,
            exportName: 'workspace-canvas',
            resourceId: 'workspace-canvas-instructions',
            resourceName: 'Workspace Canvas',
            agentSkillName: 'workspace-canvas',
            skillFile: new URL('./SKILL.md', import.meta.url),
        },
        storage,
    )
