// @vitest-environment happy-dom
import { resolve } from 'node:path'
import {
    describe,
    expect,
    it,
} from 'vitest'
import { compileThemedStylesheet } from '@lixpi/test-utils/stylesheets'

describe('ProseMirror chart', () => {
    it('fills the text column and can grow for a wrapped title', async () => {
        const css = await compileThemedStylesheet(resolve(import.meta.dirname, 'document-view.scss'))
        const rule = /\.prosemirror-chart\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''

        expect(rule).toMatch(/(?:^|[;\s])width:\s*100%/)
        expect(rule).toMatch(/(?:^|[;\s])min-height:/)
        expect(rule).not.toMatch(/(?:^|[;\s])height:/)
        expect(rule).toMatch(/--chart-title-max-height:\s*none/)
        expect(rule).toMatch(/--chart-plot-min-height:/)
        // Only charts in chat replies drop their spacing.
        expect(rule).not.toMatch(/--chart-title-padding|--chart-plot-inset/)
    })
})

describe('ProseMirror separator', () => {
    it('keeps zero width when the host sizes ordinary images', async () => {
        const css = await compileThemedStylesheet(resolve(import.meta.dirname, 'document-view.scss'))
        const style = document.createElement('style')
        const container = document.createElement('div')
        style.textContent = `${css}\nimg { width: 100%; max-width: 200px; }`
        container.innerHTML = '<img class="ProseMirror-separator"><img class="ordinary-image">'
        document.head.append(style)
        document.body.append(container)

        try {
            expect(getComputedStyle(container.querySelector('.ProseMirror-separator')!).width).toMatch(/^0(?:px)?$/)
            expect(getComputedStyle(container.querySelector('.ordinary-image')!).width).toBe('100%')
        } finally {
            style.remove()
            container.remove()
        }
    })
})
