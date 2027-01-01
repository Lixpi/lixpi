// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import { documentationDomains } from '../../catalog/domains.ts'
import { standaloneComponentExamples } from './catalog.ts'
import { mountWorkspaceExample } from './index.ts'

vi.mock('@lixpi/ui-primitives/gradients', async importOriginal => ({
    ...await importOriginal<typeof import('@lixpi/ui-primitives/gradients')>(),
    createShiftingGradientBackground: () => ({
        triggerAnimation: () => {},
        destroy: () => {},
    }),
}))

describe('Standalone canvas components', () => {
    it('gives each component a direct navigation entry', () => {
        expect(standaloneComponentExamples).toHaveLength(7)

        for (const example of standaloneComponentExamples) {
            const pages = documentationDomains.filter(domain => domain.examples.includes(example.id))
            expect(pages).toHaveLength(1)
            expect(pages[0].section).toBe('canvas-components')
            expect(pages[0].examples).toEqual([example.id])
            expect(pages[0].title).toBe(example.title)
        }
    })

    it.each(standaloneComponentExamples)('mounts $title without a canvas', async ({ id }) => {
        const host = document.createElement('div')
        document.body.append(host)
        const example = await mountWorkspaceExample(host, id)

        try {
            const stage = example.frame.stage
            expect(stage.querySelector('.workspace-pane')).toBeNull()
            expect(stage.querySelector('.workspace-canvas-action-panel-left')).toBeNull()
            expect(Boolean(stage.querySelector('.documentation-prompt-control-rail'))).toBe(id === 'workspace-prompt-controls')

            if (id === 'workspace-prompt-controls') {
                expect(stage.querySelector('.ai-prompt-media-mode-switch')).toBeTruthy()
                expect(stage.querySelector('.ai-prompt-model-menu-trigger')?.textContent).toContain('1:1')
            }
        } finally {
            example.destroy()
            host.remove()
        }
    })

    it('mounts the conversation composer with a submit button', async () => {
        const host = document.createElement('div')
        document.body.append(host)
        const example = await mountWorkspaceExample(host, 'workspace-conversation')

        try {
            const stage = example.frame.stage
            expect(stage.querySelector('[aria-label="Submit prompt"]')).toBeTruthy()
            expect(stage.querySelector('.documentation-prompt-control-rail')).toBeNull()
            expect(stage.querySelector('.ai-prompt-media-mode-switch')).toBeNull()
            expect(stage.querySelector('.ai-prompt-model-menu-trigger')).toBeNull()
            expect(stage.querySelector('[aria-label="New Document"], [aria-label="Add Image"]')).toBeNull()
        } finally {
            example.destroy()
            host.remove()
        }
    })
})
