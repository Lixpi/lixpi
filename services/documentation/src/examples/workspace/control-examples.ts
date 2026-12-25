import { Lifetime } from '@lixpi/canvas-engine/frontend/runtime'
import { createLibraryWorkspaceControlsSettings } from '@lixpi/canvas-components/library'
import { WorkspaceCanvasControls } from '@lixpi/canvas-components/workspace'
import { WorkspacePromptControlRail } from '@lixpi/canvas-components/workspace/composer'
import { ExampleFrame } from '../example-frame.ts'
import { createAppearance, FixtureWorkspaceHost } from './fixture-host.ts'
import { WorkspaceFixtures, workspaceId, organizationId } from './fixtures.ts'
import { mountPromptEditor } from './fixture-editor.ts'

export class DocumentActionsExample {
    readonly frame: ExampleFrame
    private readonly lifetime = new Lifetime()

    constructor(host: HTMLElement) {
        this.frame = new ExampleFrame(host, 'Create a local document or open the image menu to choose a file or enter a URL.')
        this.lifetime.own(() => this.frame.destroy())

        try {
            let count = 0
            const controls = new WorkspaceCanvasControls(createLibraryWorkspaceControlsSettings(createAppearance()), {
                document: host.ownerDocument,
                createDocument: async () => this.frame.report(`Created local document ${++count}.`),
                uploadFile: async file => this.frame.report(`Selected ${file.name} for local import.`),
                importUrl: async url => this.frame.report(`Selected ${url} for local import.`),
                reportError: this.frame.error,
            })
            this.lifetime.own(() => controls.destroy())
            this.frame.stage.classList.add('canvas-example-control-stage')
            const actions = controls.conversationControls?.left

            if (!actions)
                throw new Error('Document actions are unavailable')

            this.frame.stage.append(actions)
            this.frame.code(() => [
                "import { WorkspaceCanvasControls } from '@lixpi/canvas-components/workspace'",
                'const controls = new WorkspaceCanvasControls(settings, ports)',
                'const actions = controls.conversationControls?.left',
                'if (actions)',
                '    host.append(actions)',
                'return () => controls.destroy()',
            ].join('\n'))
        } catch (error) {
            this.lifetime.destroy()

            throw error
        }
    }

    destroy = (): void => this.lifetime.destroy()
}

export class PromptControlsExample {
    readonly frame: ExampleFrame
    private readonly lifetime = new Lifetime()

    constructor(host: HTMLElement) {
        this.frame = new ExampleFrame(host, 'Switch between image and video. Open the model menu to change the selection for each mode.')
        this.lifetime.own(() => this.frame.destroy())

        try {
            const document = host.ownerDocument
            const fixtures = new WorkspaceFixtures()
            this.lifetime.own(() => fixtures.destroy())
            const fixtureHost = new FixtureWorkspaceHost(fixtures, document, this.frame.report)
            this.lifetime.own(() => fixtureHost.destroy())
            const rail = new WorkspacePromptControlRail({
                document,
                modelMenuHoverBackground: createLibraryWorkspaceControlsSettings(fixtureHost.appearance).modelMenuHoverBackground,
            })
            this.lifetime.own(() => rail.destroy())
            this.frame.stage.classList.add('canvas-example-control-stage')
            this.frame.stage.append(rail.element)
            const controller = new AbortController()
            this.lifetime.own(() => controller.abort())
            const editor = mountPromptEditor(
                {
                    host: this.frame.stage,
                    initialContent: {},
                    threadId: null,
                    signal: controller.signal,
                    onSubmit: () => {},
                    onContentChange: () => {},
                },
                {
                    mountMediaModeSwitch: rail.mountMediaModeSwitch,
                    mountModelMenuControl: rail.mountModelMenuControl,
                    promptReferenceCatalog: fixtureHost.host.capabilities.promptCatalog(workspaceId, organizationId),
                    promptReferencePreviewRenderer: {
                        getNode: () => undefined,
                        environment: fixtureHost.contextEnvironment(),
                        inlinePopover: true,
                    },
                },
                this.frame.theme,
                this.frame.report,
            )
            editor.editorView.dom.hidden = true
            this.frame.code(() => [
                "import { WorkspacePromptControlRail } from '@lixpi/canvas-components/workspace/composer'",
                'const rail = new WorkspacePromptControlRail({ document: host.ownerDocument })',
                'rail.mountMediaModeSwitch(modeSwitch.element)',
                'rail.mountModelMenuControl(modelTrigger.element)',
                'host.append(rail.element)',
                'return () => rail.destroy()',
            ].join('\n'))
        } catch (error) {
            this.lifetime.destroy()

            throw error
        }
    }

    destroy = (): void => this.lifetime.destroy()
}
