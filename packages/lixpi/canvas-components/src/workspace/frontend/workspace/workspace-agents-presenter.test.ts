// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import { type CanvasOptions, type ComponentContext } from '@lixpi/canvas-engine/frontend/runtime'
import { claudeIcon, gptAvatarIcon, lixpiLogo } from '@lixpi/ui-kit/svg'
import { WorkspaceAgentsCanvas } from './workspace-agents-canvas.ts'
import { type WorkspaceAgentMonitorState } from './workspace-agent-monitor.ts'
import { type AgentsGraphNode } from './workspace-agents-graph.ts'

const idle: WorkspaceAgentMonitorState = {
    sessions: [],
    profiles: [],
    enrolledProfiles: [],
    profilesUnavailable: false,
    inventoryUnavailable: false,
    loading: false,
    harnesses: [
        {
            harness: 'claude-code',
            connection: 'connected',
            runnerAvailability: 'available',
        },
        {
            harness: 'codex',
            connection: 'connected',
            runnerAvailability: 'available',
        },
    ],
}
const glyphPath = (svg: string) => new DOMParser().parseFromString(svg, 'image/svg+xml').querySelector('path')?.getAttribute('d')

describe('agent architecture nodes', () => {
    it('places the provider artwork and connector endpoints on the same circular symbols', () => {
        const fitToContent = vi.fn(() => true)
        const createCanvas = vi.fn((_options: CanvasOptions) => ({
            ready: Promise.resolve(true),
            setScene: vi.fn(),
            setConnectionSettings: vi.fn(),
            fitToContent,
            destroy: vi.fn(),
        }))
        const view = new WorkspaceAgentsCanvas(document, { createCanvas })

        try {
            view.update(idle)
            const options = createCanvas.mock.calls[0]![0]
            const symbols = {
                lixpi: lixpiLogo,
                'claude-code': claudeIcon,
                codex: gptAvatarIcon,
            }
            expect(options.scene.nodes).toHaveLength(3)
            expect(options.scene.edges.filter(edge => (edge.data as { label: string }).label === 'Connected harness')).toHaveLength(2)

            for (const node of options.scene.nodes) {
                const data = node.data as AgentsGraphNode
                const registration = options.registry.get(node.type)!
                const contentRoot = document.createElement('div')
                const mounted = registration.mount(node, { contentRoot } as ComponentContext)
                const article = contentRoot.querySelector<HTMLElement>('article')!
                const artwork = symbols[data.harness as keyof typeof symbols]
                expect(article.querySelector('.workspace-agents-glyph svg path')?.getAttribute('d')).toBe(glyphPath(artwork))
                expect(article.dataset.state).toBe('idle')
                expect(article.getAttribute('aria-label')).toContain(data.harness === 'lixpi' ? 'Idle' : 'Connected · Idle')
                expect(article.tabIndex).toBe(0)
                const diameter = parseFloat(article.style.getPropertyValue('--workspace-agent-symbol-size'))
                const right = node.ports.find(port => port.id === 'right')!.anchor
                expect(right).toEqual({
                    x: (node.dimensions.width + diameter) / 2,
                    y: diameter / 2,
                })
                const left = node.ports.find(port => port.id === 'left')!.anchor
                expect(left).toEqual({
                    x: (node.dimensions.width - diameter) / 2,
                    y: diameter / 2,
                })
                mounted.update({
                    ...node,
                    data: {
                        ...data,
                        state: 'working',
                        relations: [],
                    },
                })
                expect(article.dataset.state).toBe('working')
                expect(article.getAttribute('aria-label')).toContain('Working')
                mounted.destroy()
            }

            view.update(idle)
            expect(fitToContent).toHaveBeenCalledOnce()
        } finally {
            view.destroy()
        }
    })
})
