import { resolve } from 'path'
import {
    describe,
    expect,
    it,
} from 'vitest'
import { compileThemedStylesheet } from '@lixpi/test-utils/stylesheets'

describe('Composition typography', () => {
    it('wraps body text at the shared size and emphasizes key terms inline', async () => {
        const css = await compileThemedStylesheet(resolve(import.meta.dirname, 'composition.scss'))
        const card = css.match(/\.ui-composition-card\s*\{([^}]+)\}/u)?.[1] ?? ''
        const body = css.match(/\.ui-composition-text-body\s*\{([^}]+)\}/u)?.[1] ?? ''
        const emphasis = css.match(/\.ui-composition-text-body strong\s*\{([^}]+)\}/u)?.[1] ?? ''

        expect(card.includes('height: auto'), 'the measured card grows and shrinks independently of the frame').toBe(true)
        expect(card.includes('overflow-wrap: anywhere'), 'long identifiers wrap inside the card').toBe(true)
        expect(/max-height|overflow:\s*(hidden|clip)/u.test(card), 'the card never clips its content').toBe(false)
        expect(body.includes('var(--web-client-font-body, 15px)'), 'the shared body size is the default').toBe(true)
        expect(body.includes('text-wrap: balance'), 'short explanations balance their lines').toBe(true)
        expect(body.includes('line-clamp'), 'the full explanation stays visible').toBe(false)
        expect(emphasis.includes('font-weight: 500'), 'key terms use the medium weight').toBe(true)
    })
})
