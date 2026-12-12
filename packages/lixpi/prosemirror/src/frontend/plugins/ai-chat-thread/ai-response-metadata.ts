import {
    type ConversationResponseMetadata,
} from '@lixpi/constants'
import { html } from '@lixpi/ui-primitives/dom'
import {
    createInfoBubble,
    type InfoBubbleInstance,
} from '@lixpi/ui-kit/components/info-bubble'
import { renderMediaModelBadge } from '@lixpi/ui-kit/components/media-model-badge'
import {
    aiRobotFaceIcon,
    lixpiLogo,
} from '@lixpi/ui-kit/svg'
import {
    getAiModelIcon,
    getAiProviderIcon,
} from './ai-provider-icons.ts'
import { parseResponseMetadata } from '../../../shared/response-metadata.ts'

const harnessLabels: Record<ConversationResponseMetadata['harness'], string> = {
    lixpi: 'Lixpi',
    'claude-code': 'Claude Code',
    codex: 'Codex',
    custom: 'Custom agent',
}

const harnessIcon = (harness: ConversationResponseMetadata['harness']): string | null => {
    if (harness === 'lixpi')
        return lixpiLogo

    if (harness === 'custom')
        return aiRobotFaceIcon

    return getAiProviderIcon(harness === 'codex' ? 'openai' : 'anthropic')
}

// The document owns attribution. This view never derives execution details
// from current composer settings or a participant's current configuration.
export class AiResponseMetadata {
    readonly element: HTMLElement
    private readonly trigger: HTMLButtonElement
    private readonly bubble: InfoBubbleInstance
    private readonly badge: HTMLElement
    private readonly fields: HTMLElement
    private signature = ''

    constructor() {
        this.badge = html`<span className="ai-response-metadata-badge"></span>` as HTMLElement
        this.fields = html`<dl className="ai-response-metadata-fields"></dl>` as HTMLElement
        const id = `ai-response-metadata-${crypto.randomUUID()}`
        this.trigger = html`
            <button
                type="button"
                className="ai-response-metadata-summary"
                aria-expanded="false"
                aria-controls=${id}
                aria-label="Response execution details"
            >${this.badge}</button>
        ` as HTMLButtonElement
        this.element = html`
            <div
                className="ai-response-metadata"
                contenteditable="false"
                hidden
                onpointerdown=${this.stopPropagation}
                onmousedown=${this.stopPropagation}
                onclick=${this.stopPropagation}
                onkeydown=${this.stopPropagation}
            >
                ${this.trigger}
            </div>
        ` as HTMLElement
        this.bubble = createInfoBubble({
            id,
            anchor: this.trigger,
            bodyContent: this.fields,
            onOpen: () => this.trigger.setAttribute('aria-expanded', 'true'),
            onClose: () => this.trigger.setAttribute('aria-expanded', 'false'),
        })
        this.bubble.dom.id = id
        document.body.append(this.bubble.dom)
        document.addEventListener(
            'keydown',
            this.handleEscape,
            true,
        )
    }

    update(value: unknown): void {
        const metadata = parseResponseMetadata(value)
        const signature = JSON.stringify(metadata)

        if (signature === this.signature)
            return

        this.signature = signature
        this.element.hidden = !metadata

        if (!metadata) {
            this.bubble.close()
            this.badge.replaceChildren()
            this.fields.replaceChildren()

            return
        }

        const harness = harnessLabels[metadata.harness]
        renderMediaModelBadge(
            this.badge,
            {
                providerTitle: harness,
                modelTitle: metadata.modelShortTitle ?? metadata.modelTitle ?? metadata.modelId ?? 'Model not reported',
                separator: ' · ',
                icon: getAiModelIcon(metadata.iconName)
                    ?? getAiProviderIcon(metadata.provider)
                    ?? harnessIcon(metadata.harness),
            },
        )
        const rows: Array<[string, string | undefined]> = [
            ['Harness', harness],
            ['Model', metadata.modelTitle ?? metadata.modelShortTitle],
            ['Model ID', metadata.modelId],
            ['Provider', metadata.provider],
            ['Reasoning effort', metadata.reasoningEffort],
            ['Reasoning mode', metadata.reasoningMode],
            ['Response detail', metadata.reasoningVerbosity],
        ]
        this.fields.replaceChildren(
            ...rows.filter(([, value]) => Boolean(value)).flatMap(
                ([label, value]) => [
                    html`<dt>${label}</dt>` as HTMLElement,
                    html`<dd>${value}</dd>` as HTMLElement,
                ],
            ),
        )
    }

    private stopPropagation = (event: Event): void => void event.stopPropagation()

    private handleEscape = (event: KeyboardEvent): void => {
        if (
            event.key !== 'Escape'
            || !this.bubble.isOpen()
        )
            return

        event.preventDefault()
        event.stopPropagation()
        this.bubble.close()
        this.trigger.focus()
    }

    destroy(): void {
        document.removeEventListener(
            'keydown',
            this.handleEscape,
            true,
        )
        this.bubble.destroy()
        this.element.remove()
    }
}
