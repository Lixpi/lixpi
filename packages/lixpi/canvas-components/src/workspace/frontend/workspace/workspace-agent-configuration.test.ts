// @vitest-environment happy-dom
import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type WorkspaceAgentConfigurationState,
} from '@lixpi/constants'
import {
    WorkspaceAgentConfiguration,
    type WorkspaceAgentConfigurationPorts,
} from './workspace-agent-configuration.ts'
import { WorkspaceAgentConfigurationDecision } from './workspace-agent-configuration-decision.ts'

const workspaceId = 'workspace'
const fixtureState = (): WorkspaceAgentConfigurationState => ({
    protocolVersion: 1,
    workspaceId,
    revision: 3,
    applied: {
        appliedAt: '2026-12-06T00:00:00.000Z',
        settings: {
            lead: { harnessId: 'lixpi' },
            modelRouting: {
                kind: 'saved-profile',
                profileId: 'research',
            },
            nativeSubagents: {
                codex: false,
                'claude-code': true,
            },
        },
    },
    canEdit: true,
    leadOptions: [],
    modelProfileOptions: [],
    accountDefaultModelProfileBelongsToViewer: true,
    effectiveModelProfileBelongsToViewer: true,
    nativeSubagentStatus: {
        codex: {
            control: 'unknown',
            observation: 'unknown',
        },
        'claude-code': {
            control: 'supported',
            observation: 'supported',
        },
    },
})

const fixture = () => {
    const state = fixtureState()
    const ports = {
        get: vi.fn<WorkspaceAgentConfigurationPorts['get']>().mockResolvedValue(state),
        update: vi.fn<WorkspaceAgentConfigurationPorts['update']>(),
        decide: vi.fn<WorkspaceAgentConfigurationPorts['decide']>(),
        cancel: vi.fn<WorkspaceAgentConfigurationPorts['cancel']>(),
    }

    return {
        ports,
        state,
    }
}

describe(WorkspaceAgentConfiguration, () => {
    it('marks an explicit model policy selection even if its ID matches the current saved policy', async () => {
        const {
            ports,
            state,
        } = fixture()
        state.effectiveModelProfileBelongsToViewer = false
        const controller = new WorkspaceAgentConfiguration(workspaceId, ports, vi.fn())
        ports.update.mockResolvedValueOnce({
            status: 'applied',
            state,
        })

        try {
            controller.setVisible(true)
            await vi.waitFor(() => expect(controller.state).toBe(state))
            controller.changeModelRouting({
                kind: 'saved-profile',
                profileId: 'research',
            })
            expect(ports.update).toHaveBeenCalledExactlyOnceWith({
                workspaceId,
                expectedRevision: state.revision,
                selectModelRouting: true,
                settings: state.applied.settings,
            })
        } finally {
            controller.destroy()
        }
    })
    it('updates one desired native mode, retaining siblings and ignoring a GET that predates the write', async () => {
        const {
            ports,
            state,
        } = fixture()
        const controller = new WorkspaceAgentConfiguration(workspaceId, ports, vi.fn())
        const oldRead = Promise.withResolvers<WorkspaceAgentConfigurationState>()
        const applied = {
            ...state,
            revision: 4,
            applied: {
                ...state.applied,
                settings: {
                    ...state.applied.settings,
                    nativeSubagents: {
                        codex: true,
                        'claude-code': true,
                    },
                },
            },
        }

        try {
            controller.setVisible(true)
            await vi.waitFor(() => expect(controller.state).toBe(state))
            ports.get.mockReturnValueOnce(oldRead.promise)
            const refreshing = controller.refresh()
            ports.update.mockResolvedValueOnce({
                status: 'applied',
                state: applied,
            })
            controller.changeNativeSubagents('codex', true)
            await vi.waitFor(() => expect(controller.state).toBe(applied))
            expect(ports.update).toHaveBeenCalledExactlyOnceWith({
                workspaceId,
                expectedRevision: 3,
                settings: applied.applied.settings,
            })
            oldRead.resolve(state)
            await refreshing
            expect(controller.state).toBe(applied)
        } finally {
            controller.destroy()
        }
    })

    it('polls idle visible settings, clears a recovered error, and rereads after showing again', async () => {
        vi.useFakeTimers()
        const {
            ports,
            state,
        } = fixture()
        const controller = new WorkspaceAgentConfiguration(workspaceId, ports, vi.fn())
        ports.get.mockRejectedValueOnce(new Error('Connection unavailable'))

        try {
            controller.setVisible(true)
            await vi.advanceTimersByTimeAsync(0)
            expect(controller.message).toBe('Workspace agent settings could not refresh.')
            await vi.advanceTimersByTimeAsync(15_000)
            expect(controller.state).toBe(state)
            expect(controller.message).toBe('')
            controller.setVisible(false)
            await vi.advanceTimersByTimeAsync(30_000)
            expect(ports.get).toHaveBeenCalledTimes(2)
            controller.setVisible(true)
            expect(ports.get).toHaveBeenCalledTimes(3)
        } finally {
            controller.destroy()
            vi.useRealTimers()
        }
    })

    it('clears the old state and blocks writes after the workspace denies access', async () => {
        const {
            ports,
            state,
        } = fixture()
        const controller = new WorkspaceAgentConfiguration(workspaceId, ports, vi.fn())

        try {
            controller.setVisible(true)
            await vi.waitFor(() => expect(controller.state).toBe(state))
            ports.get.mockRejectedValueOnce(new class extends Error { readonly code = 'WORKSPACE_AGENT_CONFIGURATION_ACCESS_DENIED' }())
            await controller.refresh()
            expect(controller.state).toBeUndefined()
            controller.changeLead({ harnessId: 'codex' })
            expect(ports.update).not.toHaveBeenCalled()
        } finally {
            controller.destroy()
        }
    })

    it.each(['finish-current-work', 'interrupt-and-restart'] as const)('offers and submits the busy decision %s', async decisionValue => {
        const {
            ports,
            state,
        } = fixture()
        const container = document.createElement('div')
        document.body.append(container)
        const controller = new WorkspaceAgentConfiguration(workspaceId, ports, () => panel.update(true))
        const panel = new WorkspaceAgentConfigurationDecision(container, controller)
        const settings = {
            ...state.applied.settings,
            lead: { harnessId: 'codex' as const },
        }
        const pending = {
            changeId: 'pending',
            baseRevision: state.revision,
            settings,
            phase: 'decision-required' as const,
            requestedAt: '2026-12-06T00:00:00.000Z',
            obstacles: [{
                id: 'work',
                kind: 'run',
                label: 'Running a task',
                canInterrupt: true,
            }],
            hasMoreObstacles: false,
            obstacleDigest: 'current-work',
            canCancel: true,
        }
        ports.update.mockResolvedValueOnce({
            status: 'decision-required',
            state: {
                ...state,
                pending,
            },
        })
        ports.decide.mockResolvedValueOnce({
            status: 'scheduled',
            state: {
                ...state,
                pending: {
                    ...pending,
                    phase: 'draining',
                },
            },
        })

        try {
            controller.setVisible(true)
            await vi.waitFor(() => expect(controller.state).toBe(state))
            controller.changeLead(settings.lead)
            const pane = '[aria-label="Apply workspace agent settings"]'
            await vi.waitFor(() => expect(container.querySelector(pane)?.textContent).toContain('Running a task'))
            expect(controller.state?.applied.settings.lead.harnessId).toBe('lixpi')
            container.querySelector<HTMLButtonElement>('.application-panel-toggle .side-panel-toggle-button')!.click()
            expect(container.querySelector(pane)).toBeNull()
            expect(ports.cancel).not.toHaveBeenCalled()
            container.querySelector<HTMLButtonElement>('.workspace-agent-pending-action')!.click()
            expect(container.querySelector(pane)).not.toBeNull()
            const label = decisionValue === 'finish-current-work' ? 'Finish current work, then apply' : 'Interrupt and restart now'
            const button = Array.from(container.querySelectorAll<HTMLButtonElement>(`${pane  } button`)).find(item => item.textContent === label)!
            button.click()
            expect(ports.decide).toHaveBeenCalledExactlyOnceWith({
                workspaceId,
                expectedRevision: 3,
                changeId: pending.changeId,
                obstacleDigest: pending.obstacleDigest,
                decision: decisionValue,
            })
            await vi.waitFor(() => expect(container.querySelector(pane)).toBeNull())
            expect(controller.state?.applied.settings.lead.harnessId).toBe('lixpi')
        } finally {
            controller.destroy()
            panel.destroy()
            container.remove()
        }
    })
})
