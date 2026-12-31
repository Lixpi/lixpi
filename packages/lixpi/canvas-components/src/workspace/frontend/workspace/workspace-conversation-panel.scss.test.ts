import { resolve } from 'path'
import {
    describe,
    expect,
    it,
} from 'vitest'
import { compileThemedStylesheet } from '@lixpi/test-utils/stylesheets'

describe('Workspace conversation stylesheet integration', () => {
    it('compiles the composer and shared transcript shell against the theme roles', async () => {
        const css = await compileThemedStylesheet(resolve(import.meta.dirname, '../composer/workspace-prompt-composer.scss'))
        const messages = css.match(/\.workspace-conversation-messages\s*\{([^}]+)\}/u)?.[1] ?? ''
        const transcript = css.match(/\.workspace-conversation-transcript \.ProseMirror\s*\{([^}]+)\}/u)?.[1] ?? ''
        expect(messages.includes('overflow-y: auto'), 'the bounded transcript must remain scrollable').toBe(true)
        expect(messages.includes('min-height: 0'), 'the transcript must shrink without compressing the input').toBe(true)
        expect(transcript.includes('background: transparent'), 'the authoritative editor must use the single conversation surface').toBe(true)
        expect(css.includes('@media (prefers-reduced-transparency: reduce)'), 'the glass surface must support reduced transparency').toBe(true)
    })

    it('keeps a fixed corner radius and limits scrolling to the text above the action row', async () => {
        const css = await compileThemedStylesheet(resolve(import.meta.dirname, '../composer/workspace-prompt-composer.scss'))
        const composer = css.match(/\.ai-prompt-input-floating\.workspace-canvas-global-composer\s*\{([^}]+)\}/u)?.[1] ?? ''
        const wrapper = css.match(/\.workspace-canvas-global-composer \.ai-prompt-input-wrapper\s*\{([^}]+)\}/u)?.[1] ?? ''
        const scroll = css.match(/\.workspace-canvas-global-composer \.ai-prompt-input-scroll\s*\{([^}]+)\}/u)?.[1] ?? ''
        const input = css.match(/\.workspace-canvas-global-composer \.ai-prompt-input-content\s*\{([^}]+)\}/u)?.[1] ?? ''
        const controls = css.match(/\.workspace-canvas-global-composer \.ai-prompt-input-controls\s*\{([^}]+)\}/u)?.[1] ?? ''
        expect(composer).toMatch(/--ai-prompt-input-ring-width:\s*1\.5px/u)
        expect(composer).toMatch(/--canvas-lixpi-prompt-radius:\s*20px/u)
        expect(wrapper).toMatch(/flex-direction:\s*column/u)
        expect(scroll).toMatch(/max-height:\s*clamp\(/u)
        expect(input).toMatch(/min-height:\s*1lh/u)
        expect(controls).toMatch(/margin-top:\s*0;/u)
        expect(controls).toMatch(/padding-left:\s*var\(--workspace-prompt-inset\)/u)
        expect(controls).toMatch(/padding-right:[^;]*--workspace-prompt-inset[^;]*--canvas-control-height[^;]*20px/u)
    })

    it('uses the reply text size, line height and color for drafts', async () => {
        const css = await compileThemedStylesheet(resolve(import.meta.dirname, '../composer/workspace-prompt-composer.scss'))
        const input = css.match(/\.workspace-canvas-global-composer \.ai-prompt-input-content\s*\{([^}]+)\}/u)?.[1] ?? ''
        const paragraph = css.match(/\.workspace-canvas-global-composer \.ai-prompt-input-content p\s*\{([^}]+)\}/u)?.[1] ?? ''
        expect(input).toMatch(/font-size:\s*calc\(var\(--canvas-font-size, 15px\) \* 14 \/ 15\)/u)
        expect(input).toMatch(/line-height:\s*var\(--canvas-line-height, 1\.5\)/u)
        expect(input).toMatch(/color:\s*var\(--canvas-lixpi-chat-response-text,/u)
        expect(paragraph).toMatch(/font-size:\s*inherit/u)
        expect(paragraph).toMatch(/line-height:\s*inherit/u)
    })

    it('leaves reply charts within the shared document text column', async () => {
        const css = await compileThemedStylesheet(resolve(import.meta.dirname, './workspace-conversation-panel.scss'))
        expect(css).not.toContain('.workspace-conversation-messages .ai-response-message-content .prosemirror-chart')
    })
})
