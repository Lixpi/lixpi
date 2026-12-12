import { resolve } from 'path'
import {
    describe,
    expect,
    it,
} from 'vitest'
import { compileThemedStylesheet } from '@lixpi/test-utils/stylesheets'

describe('Service node typography', () => {
    it('wraps the explanation at the shared body size and emphasizes key terms inline', async () => {
        const css = await compileThemedStylesheet(resolve(import.meta.dirname, 'service-node.scss'))
        const description = css.match(/\.ui-service-card-description\s*\{([^}]+)\}/u)?.[1] ?? ''
        const emphasis = css.match(/\.ui-service-card-description strong\s*\{([^}]+)\}/u)?.[1] ?? ''

        expect(description.includes('var(--web-client-font-body, 15px)'), 'the shared body size is the default').toBe(true)
        expect(description.includes('text-wrap: balance'), 'short explanations balance their lines').toBe(true)
        expect(description.includes('line-clamp'), 'the full explanation stays visible').toBe(false)
        expect(emphasis.includes('font-weight: 500'), 'key terms use the medium weight').toBe(true)
    })
})
