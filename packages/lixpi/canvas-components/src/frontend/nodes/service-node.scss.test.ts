import { resolve } from 'path'
import {
    describe,
    expect,
    it,
} from 'vitest'
import { compileThemedStylesheet } from '@lixpi/test-utils/stylesheets'

describe('Service node typography', () => {
    it('wraps the explanation at the shared body size and emphasizes key terms inline', async () => {
        const css = await compileThemedStylesheet(resolve(import.meta.dirname, 'composition.scss'))
        const card = css.match(/\.ui-composition-card\s*\{([^}]+)\}/u)?.[1] ?? ''
        const description = css.match(/\.ui-composition-text-body\s*\{([^}]+)\}/u)?.[1] ?? ''
        const emphasis = css.match(/\.ui-composition-text-body strong\s*\{([^}]+)\}/u)?.[1] ?? ''

        expect(card, 'the measured card grows and shrinks independently of the frame').toContain('height: auto')
        expect(card, 'long identifiers wrap inside the card').toContain('overflow-wrap: anywhere')
        expect(card).not.toMatch(/max-height|overflow:\s*(hidden|clip)/u)
        expect(description.includes('var(--web-client-font-body, 15px)'), 'the shared body size is the default').toBe(true)
        expect(description.includes('text-wrap: balance'), 'short explanations balance their lines').toBe(true)
        expect(description.includes('line-clamp'), 'the full explanation stays visible').toBe(false)
        expect(emphasis.includes('font-weight: 500'), 'key terms use the medium weight').toBe(true)
    })
})
