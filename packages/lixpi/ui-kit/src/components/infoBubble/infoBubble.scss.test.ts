import { describe, expect, it } from 'vitest'
import { resolve } from 'path'
import { compileThemedStylesheet } from '@lixpi/test-utils/stylesheets'

describe('InfoBubble shared surface', () => {
    it('uses one rounded surface without arrows and preserves the light dropdown surface', async () => {
        const css = await compileThemedStylesheet(resolve(import.meta.dirname, 'infoBubble.scss'))
        expect(css).toContain('border-radius: 20px')
        expect(css).toContain('background: #5d656d')
        expect(css).toContain('color: #f5f3f3')
        expect(css).toContain('box-shadow: 0 18px 44px rgba(20, 24, 30, 0.28), 0 4px 12px rgba(20, 24, 30, 0.18)')
        expect(css).not.toMatch(/::?before|::?after/)
        expect(css).toContain('.info-bubble-wrapper.dropdown-menu-popover .bubble-container')
        expect(css).toContain('border-radius: 10px')
        expect(css).toContain('box-shadow: var(--dropdown-popover-box-shadow)')
        expect(css.match(/box-shadow:/g)).toHaveLength(2)
    })
})
