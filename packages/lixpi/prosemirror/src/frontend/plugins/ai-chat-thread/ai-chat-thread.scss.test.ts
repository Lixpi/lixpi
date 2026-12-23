// @vitest-environment happy-dom
import {
    beforeAll,
    describe,
    it,
    expect,
} from 'vitest'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { withoutLayout } from '@lixpi/test-utils'
import { compileThemedStylesheet } from '@lixpi/test-utils/stylesheets'

const expectSourceToContain = (source: string, snippet: string): void => void expect(withoutLayout(source).includes(withoutLayout(snippet)), `source should contain: ${snippet}`).toBe(true)

const getPropertyValue = (source: string, selector: string, propertyName: string): string | undefined => {
    let searchStart = 0

    while (searchStart < source.length) {
        const ruleStart = source.indexOf(selector, searchStart)

        if (ruleStart < 0)
            return undefined

        const ruleEnd = source.indexOf('}', ruleStart)

        if (ruleEnd < 0)
            return undefined

        const rule = source.slice(ruleStart, ruleEnd)
        const propertyMatch = rule.match(new RegExp(`${propertyName}:\\s*([^;]+);`))

        if (propertyMatch?.[1])
            return propertyMatch[1].trim()

        searchStart = ruleEnd + 1
    }

    return undefined
}

const getBraceBalancedBlock = (source: string, selector: string): string => {
    const selectorIndex = source.indexOf(selector)
    expect(selectorIndex, `source should contain selector: ${selector}`).toBeGreaterThanOrEqual(0)
    const openBraceIndex = source.indexOf('{', selectorIndex)
    expect(openBraceIndex, `selector should open a block: ${selector}`).toBeGreaterThan(selectorIndex)

    let depth = 0

    for (let index = openBraceIndex; index < source.length; index += 1) {
        if (source[index] === '{')
            depth += 1

        if (source[index] !== '}')
            continue

        depth -= 1

        if (depth === 0)
            return source.slice(selectorIndex, index + 1)
    }

    throw new Error(`selector block should close: ${selector}`)
}

describe('ai-chat-thread.scss', () => {
    const stylesheetPath = resolve(import.meta.dirname, './chat-thread.scss')
    const scss = readFileSync(stylesheetPath, 'utf-8')
    // Values come from theme tokens, so value checks read what the default
    // theme renders. The source keeps the structural checks.
    let css = ''

    beforeAll(async () => void (css = await compileThemedStylesheet(stylesheetPath)))

    it('defines thread and user message wrapper primitives', () => {
        expectSourceToContain(scss, '.ai-chat-thread-wrapper')
        expectSourceToContain(scss, '.ai-user-message-wrapper')
        expectSourceToContain(scss, '.ai-user-message')
        expectSourceToContain(scss, '@include prompt-reference-chip-on-light-surface;')
        expectSourceToContain(scss, '.ai-submit-button')
    })

    // The shared chip partial owns reference contrast on the neutral bubble.
    it('takes its reference palette from the shared partial, declaring no colors of its own', () => {
        expectSourceToContain(scss, '@import "../prompt-reference/prompt-reference-colors";')
        expect(getPropertyValue(scss, '.ai-user-message {', '--prompt-reference-color')).toBeUndefined()
        expect(
            getPropertyValue(scss, '.ai-user-message {', '--prompt-reference-capability-module-color'),
        ).toBeUndefined()
    })

    it('covers response message and reasoning shell styles', () => {
        expectSourceToContain(scss, '.ai-response-message-wrapper')
        expectSourceToContain(scss, '.ai-response-message')
        expectSourceToContain(scss, '.ai-reasoning-section')
        expectSourceToContain(scss, '.ai-reasoning-section-spinner')
        expectSourceToContain(scss, '.is-empty')
        expectSourceToContain(scss, '.ai-response-message-content')
    })

    it('separates turns and exposes a themed failure state in the shared stylesheet', () => {
        expect(getPropertyValue(css, '.ai-chat-thread-wrapper .ai-chat-thread-content > :not([hidden]) ~ .ai-response-message-wrapper {', 'margin-top')).toBe('12px')
        expect(getPropertyValue(css, '.ai-chat-thread-wrapper .ai-chat-thread-content > :not([hidden]) ~ .ai-user-message-wrapper {', 'margin-top')).toBe('24px')
        expect(getPropertyValue(css, '.ai-chat-thread-wrapper .ai-chat-thread-content p + p {', 'margin-top')).toBe('12px')
        expect(getPropertyValue(css, '.ai-response-failure-label[hidden] {', 'display')).toBe('none')
        expect(getPropertyValue(css, '.ai-response-message-wrapper .ai-response-message.is-failed {', 'background')).toContain('--canvas-danger')
    })

    it('aligns chart titles with reply text and preserves the figure margins', () => {
        const selector = '.ai-response-message-content .prosemirror-chart {'

        expect(getPropertyValue(css, selector, '--chart-title-align')).toBe('left')
        // Space only below the title, so it stays level with the reply text.
        expect(getPropertyValue(css, selector, '--chart-title-padding')).toMatch(/^0 0 [1-9]\d*px$/)
        expect(getPropertyValue(css, selector, '--chart-plot-inset')).toBe('0')
    })

    it('keeps materialized lineage icons free of canvas-node shadows', () => void expect(getPropertyValue(css, '.ai-lineage-event-icon {', 'box-shadow')).toBe('none'))

    it('shares the generation-prompt surface style with the prompt timeline item', () => {
        const traceBlock = getBraceBalancedBlock(scss, '.ai-generation-trace-block')
        const promptSurfaceMixin = getBraceBalancedBlock(scss, '@mixin ai-generation-prompt-surface')
        const timelineSelector = '.workspace-media-generation-progress .progress-timeline-item[data-item-id="lineage:media-generation-prompt"] > .progress-timeline-content > .progress-timeline-details > .progress-timeline-summary {'

        expectSourceToContain(scss, '@mixin ai-generation-prompt-surface {')
        expectSourceToContain(css, 'border-left: 2px solid rgba(115, 87, 184, 0.34);')
        expectSourceToContain(css, 'background: rgba(115, 87, 184, 0.06);')
        expectSourceToContain(scss, timelineSelector)
        expectSourceToContain(
            getBraceBalancedBlock(scss, timelineSelector),
            '@include ai-generation-prompt-surface;',
        )
        expect(
            traceBlock.includes('.progress-timeline-item[data-item-id="lineage:media-generation-prompt"]'),
            'timeline prompt selector must not be scoped under the generation trace block',
        ).toBe(false)
        expect(
            promptSurfaceMixin.includes('max-height'),
            'generation prompt surface must render its full height',
        ).toBe(false)
        expect(
            promptSurfaceMixin.includes('overflow-y'),
            'generation prompt surface must not introduce an internal scrollbar',
        ).toBe(false)
    })

    it('contains generated-image media shell styling hooks', () => {
        expectSourceToContain(scss, '.ai-generated-image-wrapper')
        expectSourceToContain(scss, '.ai-generated-image-container')
        expectSourceToContain(scss, '.ai-generated-image-content')
        expectSourceToContain(scss, '.ai-generated-image-prompt')
        expectSourceToContain(scss, '.ai-generated-media-run-pill')
    })
})
