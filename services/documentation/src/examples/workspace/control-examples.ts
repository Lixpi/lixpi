import { Lifetime } from '@lixpi/canvas-engine/frontend/runtime'
import { PromptControlRail } from './prompt-control-rail.ts'
import './prompt-control-rail.scss'
import { ExampleFrame } from '../example-frame.ts'
import { FixtureWorkspaceHost } from './fixture-host.ts'
import {
    WorkspaceFixtures,
    workspaceId,
    organizationId,
} from './fixtures.ts'
import { mountPromptEditor } from './fixture-editor.ts'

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
            const fixtureHost = new FixtureWorkspaceHost(
                fixtures,
                document,
                this.frame.report,
            )
            this.lifetime.own(() => fixtureHost.destroy())
            const rail = new PromptControlRail(document)
            this.lifetime.own(() => rail.destroy())
            this.frame.stage.classList.add('documentation-prompt-control-stage')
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
                    mediaControls: rail,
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
            this.frame.code(
                () => [
                    "import { PromptControlRail } from './prompt-control-rail.ts'",
                    'const rail = new PromptControlRail(host.ownerDocument)',
                    'rail.mountMediaModeSwitch(modeSwitch.element)',
                    'rail.mountModelMenuControl(modelTrigger.element)',
                    'host.append(rail.element)',
                    'return () => rail.destroy()',
                ].join('\n'),
            )
        } catch (error) {
            this.lifetime.destroy()

            throw error
        }
    }

    destroy = (): void => void this.lifetime.destroy()
}
