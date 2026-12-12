// @vitest-environment happy-dom
import {
    afterEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    DOMParser,
    DOMSerializer,
} from 'prosemirror-model'
import {
    p,
    response,
    schema,
} from '@lixpi/prosemirror/test-helpers'
import { AiResponseMetadata } from './ai-response-metadata.ts'
import { aiResponseMessageNodeView } from './ai-response-message-node.ts'
import { getAiProviderIcon } from './ai-provider-icons.ts'

const metadata = {
    harness: 'claude-code',
    provider: 'anthropic',
    modelId: 'claude-opus-example',
    modelTitle: 'Claude Opus Example',
    modelShortTitle: 'Opus',
    reasoningEffort: 'high',
    iconName: 'claudeIcon',
} as const

const components: AiResponseMetadata[] = []
const createComponent = () => {
    const component = new AiResponseMetadata()
    components.push(component)
    document.body.append(component.element)

    return component
}
const panelFor = (element: HTMLElement) => document.getElementById(element.querySelector('button')!.getAttribute('aria-controls')!)!
afterEach(() => void components.splice(0).forEach(component => component.destroy()))
describe('response execution metadata', () => {
    it('renders the shared badge with a provider icon, harness and short model title', () => {
        const component = createComponent()
        component.update(metadata)
        const summary = component.element.querySelector('button')!
        expect(summary.textContent).toContain('Claude Code')
        expect(summary.textContent).toContain('Opus')
        expect(summary.textContent).not.toContain(metadata.modelId)
        expect(summary.textContent).not.toContain(metadata.modelTitle)
        expect(component.element.querySelector('.media-model-badge-icon')!.innerHTML)
            .toBe(getAiProviderIcon('anthropic'))
        expect(component.element.hidden).toBe(false)
        expect(component.element.querySelector('button')!.getAttribute('aria-expanded')).toBe('false')
        expect(panelFor(component.element).querySelector('dl')!.textContent).toContain('Reasoning effort')
        expect(panelFor(component.element).querySelector('dl')!.textContent).toContain('high')
        expect(panelFor(component.element).querySelector('dl')!.textContent).toContain(metadata.modelId)
    })

    it('uses the full model name or reported ID when no short title is available', () => {
        const component = createComponent()
        component.update({
            ...metadata,
            modelShortTitle: undefined,
        })
        expect(component.element.querySelector('button')!.textContent).toContain(metadata.modelTitle)
        component.update({
            harness: 'codex',
            modelId: 'reported-native-model',
        })
        expect(component.element.querySelector('button')!.textContent).toContain('reported-native-model')
    })

    it('preserves disclosure state across streamed content and metadata updates', () => {
        const nodeView = aiResponseMessageNodeView(
            response({
                responseMetadata: metadata,
                isReceivingAnimation: true,
            }, p('Starting')),
            null,
            () => 0,
        )
        document.body.append(nodeView.dom)
        const details = nodeView.dom.querySelector('.ai-response-metadata') as HTMLElement
        const summary = details.querySelector('button')!
        summary.click()
        const panel = panelFor(details)
        nodeView.update(response({
            responseMetadata: {
                ...metadata,
                reasoningEffort: 'medium',
            },
            isReceivingAnimation: false,
        }, p('Completed')))
        expect(nodeView.dom.querySelector('.ai-response-metadata')).toBe(details)
        expect(details.querySelector('button')).toBe(summary)
        expect(summary.getAttribute('aria-expanded')).toBe('true')
        expect(panel.parentElement).toBe(document.body)
        expect(details.contains(panel)).toBe(false)
        expect(panel.textContent).toContain('medium')
        expect(nodeView.contentDOM.contains(details)).toBe(false)
        expect(nodeView.ignoreMutation({
            target: details,
            type: 'attributes',
            attributeName: 'open',
        })).toBe(true)
        expect(nodeView.ignoreMutation({
            target: summary,
            type: 'childList',
        })).toBe(true)
        expect(nodeView.ignoreMutation({
            target: nodeView.contentDOM,
            type: 'childList',
        })).toBe(false)
        nodeView.destroy()
        expect(details.parentElement).toBeNull()
        expect(panel.isConnected).toBe(false)
        nodeView.dom.remove()
    })

    it('keeps metadata interactions out of editor and canvas event handlers while toggling the floating panel', () => {
        const component = createComponent()
        component.update(metadata)
        const outer = document.createElement('div')
        outer.append(component.element)
        const onClick = vi.fn()
        outer.addEventListener('click', onClick)
        const event = new MouseEvent('click', {
            bubbles: true,
            cancelable: true,
        })
        component.element.querySelector('button')!.dispatchEvent(event)
        expect(onClick).not.toHaveBeenCalled()
        expect(event.defaultPrevented).toBe(true)
        expect(component.element.querySelector('button')!.getAttribute('aria-expanded')).toBe('true')
        expect(component.element.contentEditable).toBe('false')
    })

    it('closes on outside click and Escape and coordinates with other bubbles', () => {
        const first = createComponent()
        const second = createComponent()
        first.update(metadata)
        second.update(metadata)
        const trigger = first.element.querySelector('button')!
        const otherTrigger = second.element.querySelector('button')!
        trigger.click()
        expect(panelFor(first.element).querySelector('.visible')).not.toBeNull()
        document.body.click()
        expect(trigger.getAttribute('aria-expanded')).toBe('false')
        trigger.click()
        otherTrigger.click()
        expect(trigger.getAttribute('aria-expanded')).toBe('false')
        expect(otherTrigger.getAttribute('aria-expanded')).toBe('true')
        document.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
        }))
        expect(otherTrigger.getAttribute('aria-expanded')).toBe('false')
        expect(document.activeElement).toBe(otherTrigger)
    })

    it('serializes attribution through document JSON and HTML without placing controls in message content', () => {
        const initial = response({ responseMetadata: metadata }, p('Answer'))
        const restored = schema.nodeFromJSON(initial.toJSON())
        expect(restored.attrs.responseMetadata).toEqual(metadata)
        const host = document.createElement('div')
        host.append(DOMSerializer.fromSchema(schema).serializeNode(restored))
        expect(host.querySelector('details')).toBeNull()
        const parsed = DOMParser.fromSchema(schema).parse(host)
        expect(parsed.firstChild!.attrs.responseMetadata).toEqual(metadata)
        expect(parsed.textContent).toBe('Answer')
    })

    it('does not infer missing execution metadata and escapes model names', () => {
        const component = createComponent()
        component.update({
            ...metadata,
            modelShortTitle: '<img src=x onerror=alert(1)>',
        })
        expect(component.element.querySelector('img')).toBeNull()
        expect(component.element.textContent).toContain('<img src=x onerror=alert(1)>')
        component.update(null)
        expect(component.element.hidden).toBe(true)
        expect(component.element.querySelector('button')!.getAttribute('aria-expanded')).toBe('false')
        expect(component.element.textContent!.trim()).toBe('')
    })

    it.each([
        ['lixpi', 'Lixpi'],
        ['codex', 'Codex'],
        ['custom', 'Custom agent'],
    ])('renders the %s harness without inventing an effort value', (harness, label) => {
        const component = createComponent()
        component.update({
            harness,
            modelShortTitle: 'Test model',
        })
        expect(component.element.querySelector('button')!.textContent).toContain(label)
        expect(component.element.querySelector('.media-model-badge-icon')).not.toBeNull()
        expect(panelFor(component.element).querySelector('dl')!.textContent).not.toContain('Reasoning effort')
    })
})
