import { LibraryExample } from "./library-example.ts"
import { ProgressExample, OutputDetailsExample } from "./standalone-examples.ts"
import { DocumentActionsExample, PromptControlsExample } from "./control-examples.ts"
import {
    type ExampleFrame,
} from '../example-frame.ts'
import {
    FullWorkspaceExample,
    DocumentNodesExample,
    ArtifactNodesExample,
    OperationNodesExample,
} from './canvas-examples.ts'
import {
    ConversationExample,
    ContextExample,
    RightPanelExample,
    GenerationHistoryExample,
} from './panel-examples.ts'
import { WorkspaceDiagramExample } from './diagram-example.ts'

export const mountWorkspaceExample = async (
    host: HTMLElement,
    id: string,
): Promise<{
    frame: ExampleFrame
    destroy: () => void
}> => {
    switch (id) {
        case 'workspace-document-actions':
            return new DocumentActionsExample(host)
        case 'workspace-prompt-controls':
            return new PromptControlsExample(host)
        case 'workspace-canvas':
            return new FullWorkspaceExample(
                host,
                {
                    workspaceControls: false,
                    fitOnMount: true,
                },
            )
        case 'workspace-documents':
            return new DocumentNodesExample(host)
        case 'workspace-artifacts':
            return new ArtifactNodesExample(host)
        case 'workspace-operations':
            return new OperationNodesExample(host)
        case 'workspace-artifact-library':
            return new LibraryExample(host, 'artifacts')
        case 'workspace-media-library':
            return new LibraryExample(host, 'media')
        case 'workspace-capability-library':
            return new LibraryExample(host, 'capabilities')
        case 'workspace-conversation':
            return new ConversationExample(host)
        case 'workspace-history':
            return new GenerationHistoryExample(host)
        case 'workspace-context-preview':
            return new ContextExample(host)
        case 'workspace-generation-progress':
            return new ProgressExample(host)
        case 'workspace-output-details':
            return new OutputDetailsExample(host)
        case 'workspace-right-panel':
            return new RightPanelExample(host)
        case 'workspace-diagram':
            return new WorkspaceDiagramExample(host)
        default:
            throw new Error(`Unknown workspace example: ${id}`)
    }
}
