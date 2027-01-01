import { createNatsSubscriptions } from '../create-nats-subscriptions.ts'
import {
    getNatsSubjectPath,
    type WorkspaceArtifactRequest,
} from '@lixpi/constants'
import { createWorkspaceTreeHandlers } from '../../services/workspace-navigation/workspace-tree-handlers.ts'
import { canvasCollaboration } from '../../services/canvas-collaboration.ts'
import { canEditWorkspace } from '../../services/workspace-navigation/access.ts'

import Organization from '../../models/organization.ts'
import Workspace from '../../models/workspace.ts'
import { workspaceAgentConfiguration } from '../../llm/agent/workspace-agent-configuration-adapters.ts'
import { workspaceTreeService } from '../../services/workspace-tree-service.ts'
import { workspaceArtifacts } from '../../services/workspace-artifacts.ts'
import {
    manageCompositions,
    resolveWorkspaceComposition,
} from '../../capability-system/composition-adapter.ts'

const treeHandlers = createWorkspaceTreeHandlers(workspaceTreeService)
const createWorkspacePath = getNatsSubjectPath(subjects => subjects.WORKSPACE_SUBJECTS.CREATE_WORKSPACE)
const updateWorkspacePath = getNatsSubjectPath(subjects => subjects.WORKSPACE_SUBJECTS.UPDATE_WORKSPACE)

const manageArtifacts = async (data: {
    user: { userId: string }
    workspaceId: string
    artifact: Omit<WorkspaceArtifactRequest, 'workspaceId'>
}) => {
    try {
        return await workspaceArtifacts.execute(
            data.user.userId,
            {
                ...data.artifact,
                workspaceId: data.workspaceId,
            },
        )
    } catch (error) {
        return { error: error instanceof Error ? error.message : 'WORKSPACE_ARTIFACT_FAILED' }
    }
}

// The workspace tree subjects (the user's tree, create, rename and annotate,
// move, headings and subtree delete) come from the API workspace domain.
// The API keeps reading a workspace and saving its canvas, and fills in the
// user's first organization when a create request names none.
export const workspaceSubjects = createNatsSubscriptions(
    'workspace',
    {
        ...treeHandlers,
        [updateWorkspacePath]: async (data: any) => data.artifact ? manageArtifacts(data) : treeHandlers[updateWorkspacePath](data),
        [getNatsSubjectPath(subjects => subjects.WORKSPACE_SUBJECTS.COMPOSITIONS.RESOLVE)]: resolveWorkspaceComposition,
        [getNatsSubjectPath(subjects => subjects.WORKSPACE_SUBJECTS.COMPOSITIONS.MANAGE)]: manageCompositions,
        [getNatsSubjectPath(subjects => subjects.WORKSPACE_SUBJECTS.AGENT_CONFIGURATION.GET)]: async (data: any) =>
            await workspaceAgentConfiguration().read(data.workspaceId, data.user.userId),
        [getNatsSubjectPath(subjects => subjects.WORKSPACE_SUBJECTS.AGENT_CONFIGURATION.UPDATE)]: async (data: any) =>
            await workspaceAgentConfiguration().update(
                data,
                data.user.userId,
                'workspace-settings',
            ),
        [getNatsSubjectPath(subjects => subjects.WORKSPACE_SUBJECTS.AGENT_CONFIGURATION.DECIDE)]: async (data: any) =>
            await workspaceAgentConfiguration().decide(data, data.user.userId),
        [getNatsSubjectPath(subjects => subjects.WORKSPACE_SUBJECTS.AGENT_CONFIGURATION.CANCEL)]: async (data: any) =>
            await workspaceAgentConfiguration().cancel(data, data.user.userId),
        [createWorkspacePath]: async (data: any) => {
            if (
                data.organizationId
                || !data.user?.userId
            )
                return await treeHandlers[createWorkspacePath](data)

            const [organization] = await Organization.getUserOrganizations({ userId: data.user.userId })

            if (!organization)
                return { error: 'ORGANIZATION_ACCESS_DENIED' }

            return await treeHandlers[createWorkspacePath]({
                ...data,
                organizationId: organization.organizationId,
            })
        },
        [getNatsSubjectPath(subjects => subjects.WORKSPACE_SUBJECTS.GET_WORKSPACE)]: async (data: any) => {
            if (data.artifact?.action === 'list')
                return manageArtifacts(data)

            const workspace = await Workspace.getWorkspace({
                workspaceId: data.workspaceId,
                userId: data.user.userId,
            })

            return workspace
        },
        [getNatsSubjectPath(subjects => subjects.WORKSPACE_SUBJECTS.CANVAS_COLLABORATE)]: async (data: any) =>
            await canvasCollaboration.handle(data.user.userId, data),
        [getNatsSubjectPath(subjects => subjects.WORKSPACE_SUBJECTS.UPDATE_CANVAS_STATE)]: async (data: any) => {
            const workspace = await Workspace.getWorkspace({
                userId: data.user.userId,
                workspaceId: data.workspaceId,
            })

            if ('error' in workspace)
                return workspace

            if (workspace.deletingAt)
                return { error: 'WORKSPACE_DELETING' }

            if (!canEditWorkspace(workspace.accessLevel))
                return { error: 'PERMISSION_DENIED' }

            return await canvasCollaboration.saveHumanCanvas({
                userId: data.user.userId,
                workspaceId: data.workspaceId,
                canvasState: data.canvasState,
                expectedCanvasStateUpdatedAt: data.expectedCanvasStateUpdatedAt,
                expectedUpdatedAt: data.expectedUpdatedAt,
                persistViewport: data.persistViewport === true,
                ...(typeof data.sessionId === 'string' ? { sessionId: data.sessionId } : {}),
            })
        },
    },
)
