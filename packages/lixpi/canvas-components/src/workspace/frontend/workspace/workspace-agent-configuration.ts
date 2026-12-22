import {
    type WorkspaceAgentConfigurationCancelRequest,
    type WorkspaceAgentConfigurationDecideRequest,
    type WorkspaceAgentConfigurationReadRequest,
    type WorkspaceAgentConfigurationResult,
    type WorkspaceAgentConfigurationState,
    type WorkspaceAgentConfigurationUpdateRequest,
    type WorkspaceAgentLead,
    type WorkspaceAgentModelRouting,
    type WorkspaceAgentSettings,
    type WorkspaceNativeHarness,
} from '@lixpi/constants'

export type WorkspaceAgentConfigurationPorts = {
    get(request: WorkspaceAgentConfigurationReadRequest): Promise<WorkspaceAgentConfigurationState>
    update(request: WorkspaceAgentConfigurationUpdateRequest): Promise<WorkspaceAgentConfigurationResult>
    decide(request: WorkspaceAgentConfigurationDecideRequest): Promise<WorkspaceAgentConfigurationResult>
    cancel(request: WorkspaceAgentConfigurationCancelRequest): Promise<WorkspaceAgentConfigurationResult>
}

const configurationPollMs = 2500
const idleConfigurationPollMs = 15_000
const unavailableConfigurationCodes = new Set([
    'ACCOUNT_ADMISSION_DENIED',
    'CONVERSATION_WORKSPACE_ACCESS_DENIED',
    'WORKSPACE_ACCESS_DENIED',
    'WORKSPACE_AGENT_CONFIGURATION_ACCESS_DENIED',
    'WORKSPACE_NOT_FOUND',
])
const rejectionMessages: Record<string, string> = {
    WORKSPACE_AGENT_CONFIGURATION_STALE: 'Workspace agent settings changed. Check the current settings and try again.',
    WORKSPACE_AGENT_CONFIGURATION_INVALID: 'These workspace agent settings are unavailable.',
    WORKSPACE_COMPOSITION_POLICY_OWNER_REQUIRED: 'Only the workspace owner can change composition approvals.',
    WORKSPACE_AGENT_LEAD_UNAVAILABLE: 'This lead is unavailable.',
    WORKSPACE_AGENT_MODEL_PROFILE_UNAVAILABLE: 'This model routing policy is unavailable.',
}

export class WorkspaceAgentConfiguration {
    state?: WorkspaceAgentConfigurationState
    busy = false
    message = ''
    private visible = false
    private disposed = false
    private readVersion = 0
    private loadFailed = false
    private timer?: ReturnType<typeof setTimeout>

    constructor(
        readonly workspaceId: string,
        private readonly ports: WorkspaceAgentConfigurationPorts | undefined,
        private readonly changed: () => void,
    ) {}

    setVisible(visible: boolean): void {
        if (this.visible === visible)
            return

        this.visible = visible

        if (visible)
            void this.refresh()
        else {
            this.readVersion++
            clearTimeout(this.timer)
        }
    }

    async refresh(): Promise<void> {
        clearTimeout(this.timer)

        if (
            !this.ports
            || !this.visible
            || this.disposed
            || this.busy
        )
            return

        const version = ++this.readVersion

        try {
            const state = await this.ports.get({ workspaceId: this.workspaceId })

            if (version !== this.readVersion)
                return

            this.receive(state)

            if (this.loadFailed)
                this.message = ''

            this.loadFailed = false
        } catch (error) {
            if (version === this.readVersion) {
                this.loadFailed = true

                if (this.accessLost(error)) {
                    this.state = undefined
                    this.message = 'Workspace agent settings are unavailable to you.'
                } else
                    this.message = 'Workspace agent settings could not refresh.'
            }
        } finally {
            if (version === this.readVersion) {
                this.changed()
                this.poll()
            }
        }
    }

    private receive(state: WorkspaceAgentConfigurationState): void {
        if (
            state.workspaceId === this.workspaceId
            && (this.state?.revision ?? 0) <= state.revision
        )
            this.state = state
    }

    private poll(): void {
        clearTimeout(this.timer)

        if (
            this.visible
            && !this.disposed
        )
            this.timer = setTimeout(() => void this.refresh(), this.state?.pending ? configurationPollMs : idleConfigurationPollMs)
    }

    changeCompositionApprovalMode(compositionApprovalMode: 'ask' | 'review' | 'full'): void {
        if (this.state?.canManageCompositionPolicy)
            this.update({ compositionApprovalMode })
    }

    changeLead(lead: WorkspaceAgentLead): void {
        this.update({ lead })
    }

    changeModelRouting(modelRouting: WorkspaceAgentModelRouting): void {
        this.update({ modelRouting }, true)
    }

    changeNativeSubagents(
        harness: WorkspaceNativeHarness,
        enabled: boolean,
    ): void {
        const nativeSubagents = this.state?.applied.settings.nativeSubagents

        if (nativeSubagents)
            this.update({ nativeSubagents: {
                ...nativeSubagents,
                [harness]: enabled,
            } })
    }

    private update(
        patch: Partial<WorkspaceAgentSettings>,
        selectModelRouting?: true,
    ): void {
        const state = this.state

        if (
            !state
            || state.pending
        )
            return

        void this.perform(
            ports => ports.update({
                workspaceId: this.workspaceId,
                expectedRevision: state.revision,
                ...(selectModelRouting && { selectModelRouting }),
                settings: {
                    ...state.applied.settings,
                    ...patch,
                },
            }),
        )
    }

    decide(decision: WorkspaceAgentConfigurationDecideRequest['decision']): void {
        const state = this.state
        const pending = state?.pending

        if (
            !state
            || pending?.phase !== 'decision-required'
        )
            return

        void this.perform(
            ports => ports.decide({
                workspaceId: this.workspaceId,
                expectedRevision: state.revision,
                changeId: pending.changeId,
                obstacleDigest: pending.obstacleDigest,
                decision,
            }),
        )
    }

    cancel(): void {
        const state = this.state
        const pending = state?.pending

        if (
            !state
            || !pending?.canCancel
        )
            return

        void this.perform(
            ports => ports.cancel({
                workspaceId: this.workspaceId,
                expectedRevision: state.revision,
                changeId: pending.changeId,
            }),
        )
    }

    private async perform(operation: (ports: WorkspaceAgentConfigurationPorts) => Promise<WorkspaceAgentConfigurationResult>): Promise<void> {
        if (
            !this.ports
            || !this.state?.canEdit
            || this.busy
            || this.disposed
            || !this.visible
        )
            return

        this.readVersion++
        clearTimeout(this.timer)
        this.busy = true
        this.message = ''
        this.changed()

        try {
            const result = await operation(this.ports)

            if (this.disposed)
                return

            this.receive(result.state)

            if (result.status === 'rejected')
                this.message = rejectionMessages[result.reason ?? ''] ?? 'Could not change the workspace agent settings.'
        } catch (error) {
            if (!this.disposed) {
                if (this.accessLost(error)) {
                    this.state = undefined
                    this.message = 'Workspace agent settings are unavailable to you.'
                    this.loadFailed = true
                } else
                    this.message = 'Could not change the workspace agent settings.'
            }
        } finally {
            this.busy = false

            if (!this.disposed) {
                this.changed()
                this.poll()
            }
        }
    }

    private accessLost(error: unknown): boolean {
        return error instanceof Error
            && 'code' in error
            && typeof error.code === 'string'
            && unavailableConfigurationCodes.has(error.code)
    }

    destroy(): void {
        this.disposed = true
        this.setVisible(false)
    }
}
