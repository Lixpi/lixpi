import {
    type PromptComposerHandle,
} from '@lixpi/prosemirror/frontend/editor'
import {
    type AiPromptComposerSubmitData,
} from '../../shared/composer/canvas-conversation-content.ts'
export type { AiPromptComposerSubmitData } from '../../shared/composer/canvas-conversation-content.ts'
import {
    createShiftingGradientBackground,
    type ShiftingGradientMotion,
} from '@lixpi/ui-primitives/gradients'
import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import { Lifetime } from '@lixpi/canvas-engine/frontend/runtime'

export type PromptComposerEditor = PromptComposerHandle

export type PromptComposerEditorRequest = {
    host: HTMLElement
    initialContent: object
    threadId: string | null
    signal: AbortSignal
    onSubmit: (data: AiPromptComposerSubmitData) => void | Promise<void>
    onSubmitError?: (error: Error) => void
    onContentChange: (content: object) => void
}

export type AiPromptComposerConfig = {
    document: Document
    appearance: {
        popoverBoxShadow: string
        useShiftingGradientBackground: boolean
        gradientColors: string[]
    }
    mountEditor: (request: PromptComposerEditorRequest) => PromptComposerEditor
    initialContent?: object
    threadId?: string | null
    className?: string
    useGradient?: boolean
    onSubmit: (data: AiPromptComposerSubmitData) => void | Promise<void>
    onSubmitError?: (error: Error) => void
    onContentChange?: (value: object) => void
}

export type AiPromptComposerInstance = {
    readonly element: HTMLElement
    readonly editorContainer: HTMLElement
    readContent: () => object | null
    emptyContent: () => object | null
    applyModelPreferences: PromptComposerHandle['applyModelPreferences']
    insertCapabilityReference: PromptComposerHandle['insertCapabilityReference']
    setGradient: (colors: string[] | null) => void
    triggerGradientAnimation: (motion?: ShiftingGradientMotion) => void
    focus: () => void
    restoreContent: (content: object) => void
    destroy: () => void
}

class AiPromptComposer implements AiPromptComposerInstance {
    readonly element: HTMLDivElement
    readonly editorContainer: HTMLDivElement
    private readonly lifetime = new Lifetime()
    private editor: PromptComposerEditor | null = null
    private gradientColors: string[] | null = null
    private gradient: ReturnType<typeof createShiftingGradientBackground> | null = null

    constructor(config: AiPromptComposerConfig) {
        const html = createDocumentHtml(config.document)
        const className = ['ai-prompt-input-floating', 'nopan', config.className].filter(Boolean).join(' ')
        this.element = html`<div className=${className}></div>` as HTMLDivElement
        this.element.style.setProperty('--dropdown-popover-box-shadow', config.appearance.popoverBoxShadow)
        this.lifetime.own(() => this.element.remove())
        this.editorContainer = html`<div className="floating-input-editor nopan"></div>` as HTMLDivElement
        this.element.appendChild(this.editorContainer)

        try {
            this.lifetime.own(() => {
                this.gradient?.destroy()
                this.gradient = null
            })
            const enabled = config.useGradient ?? config.appearance.useShiftingGradientBackground
            this.setGradient(enabled ? config.appearance.gradientColors : null)

            const editor = config.mountEditor({
                host: this.editorContainer,
                initialContent: config.initialContent ?? {},
                threadId: config.threadId ?? null,
                signal: this.lifetime.signal,
                onContentChange: value => {
                    if (!this.lifetime.signal.aborted)
                        config.onContentChange?.(value)
                },
                onSubmitError: error => {
                    if (!this.lifetime.signal.aborted)
                        config.onSubmitError?.(error)
                },
                onSubmit: data => {
                    if (!this.lifetime.signal.aborted)
                        return config.onSubmit(data)
                },
            })
            this.editor = editor
            this.lifetime.own(() => {
                this.editor = null
                editor.destroy()
            })
        } catch (error) {
            this.lifetime.destroy()

            throw error
        }
    }

    readContent = (): object | null => this.editor?.readContent() ?? null
    emptyContent = (): object | null => this.editor?.emptyContent() ?? null
    applyModelPreferences = (models: Parameters<PromptComposerHandle['applyModelPreferences']>[0]): void =>
        void this.editor?.applyModelPreferences(models)
    insertCapabilityReference = (reference: Parameters<PromptComposerHandle['insertCapabilityReference']>[0]): void =>
        void this.editor?.insertCapabilityReference(reference)
    setGradient = (colors: string[] | null): void => {
        if (this.lifetime.signal.aborted)
            return

        if (
            colors
            && colors.length !== 4
        )
            throw new Error('Composer gradient requires four colors')

        if (
            colors
            && colors.every((color, index) => color === this.gradientColors?.[index])
        )
            return

        this.gradient?.destroy()
        this.gradient = null
        this.gradientColors = null

        if (colors) {
            this.gradient = createShiftingGradientBackground(this.element, { colors: [colors[0], colors[1], colors[2], colors[3]] })
            this.gradientColors = [...colors]
        }
    }

    triggerGradientAnimation = (motion?: ShiftingGradientMotion): void => void this.gradient?.triggerAnimation(motion)
    focus = (): void => void this.editor?.focus()

    restoreContent = (content: object): void => {
        if (!this.editor)
            throw new Error('AI_PROMPT_COMPOSER_NOT_READY')

        this.editor.restoreContent(content)
    }

    destroy = (): void => void this.lifetime.destroy()
}

export const createAiPromptComposer = (config: AiPromptComposerConfig): AiPromptComposerInstance => new AiPromptComposer(config)
