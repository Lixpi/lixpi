// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { documentationDomains } from '../../catalog/domains.ts'
import { standaloneComponentExamples } from './catalog.ts'
import { mountWorkspaceExample } from './index.ts'

describe('Standalone canvas components', () => {
    it('gives each component a direct navigation entry', () => {
        expect(standaloneComponentExamples).toHaveLength(8)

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
            expect(Boolean(stage.querySelector('.workspace-canvas-action-panel-left'))).toBe(id === 'workspace-document-actions')
            expect(Boolean(stage.querySelector('.workspace-canvas-right-control-rail'))).toBe(id === 'workspace-prompt-controls')

            if (id === 'workspace-prompt-controls') {
                expect(stage.querySelector('.ai-prompt-media-mode-switch')).toBeTruthy()
                expect(stage.querySelector('.ai-prompt-model-menu-trigger')?.textContent).toContain('1:1')
            }

            if (id === 'workspace-document-actions') {
                stage.querySelector<HTMLButtonElement>('[aria-label="Add Image"]')?.click()
                expect(stage.querySelector('.workspace-image-submenu')).toBeTruthy()
            }
        } finally {
            example.destroy()
            host.remove()
        }
    })
})
