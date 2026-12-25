import { Lifetime } from '@lixpi/canvas-engine/frontend/runtime'
import { createMediaGenerationProgress } from '@lixpi/canvas-components/workspace/progress'
import { WorkspaceOutputDetails, createGeneratedOutputDetailsSidebar } from '@lixpi/canvas-components/workspace/review'
import { createDefaultMediaGenerationRunProgress, type MediaGenerationRunStatus } from '@lixpi/constants'
import { html } from '@lixpi/ui-primitives/dom'
import { fixtureTime } from './fixtures.ts'
import { createCanvasFixture } from './node-fixtures.ts'
import { PanelExample, progressState } from './panel-examples.ts'

export class ProgressExample extends PanelExample {
    constructor(host: HTMLElement) {
        super(host, 'Change the status and message to update the generation timeline.')

        try {
            const stage = html`<div className="canvas-workspace-inspector-stage"></div>` as HTMLElement
            this.frame.stage.append(stage)
            let status: MediaGenerationRunStatus = 'running'
            let message = 'Preparing the supplied references.'
            const state = () => ({
                ...progressState(status),
                message,
                progress: createDefaultMediaGenerationRunProgress(status, message),
            })
            const progress = createMediaGenerationProgress({
                id: 'fixture-live-progress',
                state: state(),
                defaultExpanded: true,
            })
            this.lifetime.own(() => progress.destroy())
            stage.append(progress.element)
            this.frame.select(
                'Pipeline status',
                status,
                {
                    pending: 'Pending',
                    running: 'Running',
                    completed: 'Completed',
                    failed: 'Failed',
                    cancelled: 'Cancelled',
                },
                value => {
                    status = value as MediaGenerationRunStatus
                    progress.update(state())
                },
            )
            this.frame.text('Pipeline message', message, value => {
                message = value
                progress.update(state())
            })
            this.frame.code(() => [
                "import { createMediaGenerationProgress } from '@lixpi/canvas-components/workspace/progress'",
                '',
                'const progress = createMediaGenerationProgress({',
                "    id: 'fixture-live-progress',",
                '    state: ' + JSON.stringify(state(), null, 4) + ',',
                '    defaultExpanded: true,',
                '})',
                'host.append(progress.element)',
            ].join('\n'))
        } catch (error) {
            this.lifetime.destroy()

            throw error
        }
    }
}

export class OutputDetailsExample extends PanelExample {
    private details = new Lifetime()
    private readonly detailsHost = html`<div className="canvas-workspace-output-details-host"></div>` as HTMLElement
    private readonly state = progressState('completed')
    private detailsType: 'image' | 'capabilityArtifact' = 'image'

    constructor(host: HTMLElement) {
        super(host, 'Choose an image or an artifact to inspect its metadata and available settings.')

        try {
            this.frame.stage.append(this.detailsHost)
            this.lifetime.own(() => this.details.destroy())
            this.frame.select(
                'Output type',
                this.detailsType,
                { image: 'Image', capabilityArtifact: 'Capability Artifact' },
                type => this.showDetails(type as typeof this.detailsType),
            )
            this.showDetails(this.detailsType)
            this.frame.button('Reopen details', () => this.showDetails(this.detailsType))
            this.frame.code(() => [
                "import { WorkspaceOutputDetails, createGeneratedOutputDetailsSidebar } from '@lixpi/canvas-components/workspace/review'",
                '',
                'const sidebar = createGeneratedOutputDetailsSidebar({',
                '    onClose: () => sidebar.destroy(),',
                '    renderContent: body => new WorkspaceOutputDetails(body, node, ports),',
                '})',
                'host.append(sidebar.element)',
            ].join('\n'))
        } catch (error) {
            this.lifetime.destroy()

            throw error
        }
    }

    private showDetails(type: 'image' | 'capabilityArtifact'): void {
        this.detailsType = type
        this.details.destroy()
        this.details = new Lifetime()
        this.detailsHost.replaceChildren()
        const node = createCanvasFixture(this.fixtures).nodes.find(candidate => candidate.type === type)

        if (
            !node
            || (node.type !== 'image' && node.type !== 'capabilityArtifact')
        )
            return

        const sidebar = createGeneratedOutputDetailsSidebar({
            onClose: () => this.detailsHost.replaceChildren(),
            renderContent: body => new WorkspaceOutputDetails(
                body,
                node,
                {
                    assets: this.fixtureHost.assetDetails,
                    getDescriptor: mediaNode => this.fixtures.getAsset(mediaNode.assetId)?.descriptor,
                    getArtifactDefinition: artifactTypeId => this.fixtures.artifacts.frontend.require(artifactTypeId),
                    getArtifactDocument: assetId => this.fixtures.readDocument(assetId, 'capabilityArtifact')?.doc,
                    getBranchMediaTarget: () => null,
                    getMediaBranchTarget: () => null,
                    mountMediaHistory: () => null,
                    mountBranchHistory: () => null,
                    mountArtifactHistory: () => null,
                    getProgress: () => this.state,
                    progressDetails: {},
                    now: () => fixtureTime,
                },
            ),
        })
        this.details.own(() => sidebar.destroy())
        this.detailsHost.append(sidebar.element)
    }
}
