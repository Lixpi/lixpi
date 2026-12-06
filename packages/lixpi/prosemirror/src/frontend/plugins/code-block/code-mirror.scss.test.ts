// @vitest-environment happy-dom
import { readFileSync } from 'fs'
import { resolve } from 'path'
import {
    describe,
    expect,
    it,
} from 'vitest'
import { withoutLayout } from '@lixpi/test-utils'

const extractFlatRule = (source: string, selector: string): string => {
    const start = source.indexOf(`${selector} {`)
    const end = source.indexOf('\n}', start)

    if (
        start === -1
        || end === -1
    )
        throw new Error(`Missing flat SCSS rule: ${selector}`)

    return source.slice(start, end)
}

const expectRuleToContain = (rule: string, declaration: string): void => void expect(withoutLayout(rule).includes(withoutLayout(declaration)), `rule should contain: ${declaration}`).toBe(true)

const expectRuleNotToContain = (rule: string, declaration: string): void => void expect(withoutLayout(rule).includes(withoutLayout(declaration)), `rule should not contain: ${declaration}`).toBe(false)

describe('code-mirror.scss', () => {
    const scss = readFileSync(resolve(import.meta.dirname, 'code-mirror.scss'), 'utf-8')

    it('clips the wrapper instead of making it a scroll container that traps a wheel scroll', () => {
        const wrapperRule = extractFlatRule(scss, '.code-block-wrapper')

        expectRuleToContain(wrapperRule, 'overflow: clip;')
        expectRuleNotToContain(wrapperRule, 'overflow: hidden;')
    })

    it('lets a vertical scroll continue past the editor while horizontal scrolling stays inside it', () => {
        const scrollerRule = extractFlatRule(scss, '.code-block-wrapper .cm-scroller')

        expectRuleToContain(scrollerRule, 'overscroll-behavior-y: auto;')
        expectRuleNotToContain(scrollerRule, 'overscroll-behavior-x:')
        expectRuleNotToContain(scrollerRule, 'overflow')
    })
})
