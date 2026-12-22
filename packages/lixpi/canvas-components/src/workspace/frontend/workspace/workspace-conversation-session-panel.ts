import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import { createButton } from '@lixpi/ui-kit/components/button'
import {
    CONVERSATION_DEFAULT_PARTICIPANT_ID,
    type ConversationParticipant,
    type ConversationLaunchChoice,
    type AgentFileGrantSelection,
    type ConversationSessionCommand,
    type ConversationSessionLifecycle,
    type ConversationSessionRecovery,
    type ConversationTaskState,
} from '@lixpi/constants'
import {
    canAddressConversationParticipant,
    type WorkspaceConversationSession,
} from './workspace-conversation-session.ts'

type ConfirmedCommand = Extract<ConversationSessionCommand, { kind: 'terminate' | 'clear' }>
const participantLabels: Record<ConversationParticipant['state'], string> = {
    available: 'Available',
    requested: 'Waiting to start',
    disconnected: 'Disconnected',
    terminating: 'Stopping',
    terminated: 'Stopped',
}
const lifecycleLabels: Record<ConversationSessionLifecycle, string> = {
    active: '',
    closing: 'Stopping session...',
    closed: 'Session stopped. Start a new conversation to continue.',
    clearing: 'Clearing session history...',
    cleared: 'Session history cleared.',
}

const taskLabels: Record<ConversationTaskState, string> = {
    'awaiting-review': 'Awaiting capability tier review',
    accepted: 'Queued',
    running: 'Working',
    completed: 'Completed',
    failed: 'Failed',
    cancelled: 'Cancelled',
    'outcome-unknown': 'Work outcome is uncertain',
}
const launchReasons: Record<string,string> = {
    CONVERSATION_FILE_GRANT_UNAVAILABLE: "The selected file permission is no longer available.",
    CONVERSATION_FILE_GRANT_PARENT_REQUIRED: "The parent agent must have access to these files on the same runner.",
    CONVERSATION_AUTH_MODE_CHANGED: "The saved billing or sign-in preference has changed.",
    CONVERSATION_AUTH_MODE_UNAVAILABLE: "This profile cannot use the saved sign-in method.",
    CONVERSATION_CLAUDE_SIGN_IN_REQUIRED: "Open Settings, connect Claude Code, then retry this participant.",
    CONVERSATION_HELPER_LAUNCH_GRANT_REQUIRED: "Agents need a runner profile authorized for helpers in Settings.",
    CONVERSATION_LAUNCH_ALLOWANCE_EXHAUSTED: "The helper launch allowance has been used.",
    CONVERSATION_HELPER_LAUNCH_LIMIT_REACHED: "This session has reached its helper launch limit.",
    CONVERSATION_HELPER_DEPTH_EXCEEDED: "This helper would be deeper than the allowed number of levels.",
    CONVERSATION_HELPER_TIER_INELIGIBLE: "The helper's model is outside the task's capability range.",
    CONVERSATION_RUNNER_PROFILE_SELECTION_REQUIRED: "Select a runner profile.",
    CONVERSATION_HOSTED_RUNNER_CAPACITY_UNAVAILABLE: "Waiting for a hosted runner slot.",
    CONVERSATION_RUNNER_CAPACITY_UNAVAILABLE: "Waiting for a runner slot.",
    CONVERSATION_RUNNER_PROFILE_UNAVAILABLE: "Waiting for the selected runner profile.",
}

const claimLabels = {
    held: 'Held',
    'outcome-unknown': 'Owner availability is uncertain',
    releasing: 'Releasing',
}
const recoveryLabels: Record<ConversationSessionRecovery['state'], string> = {
    grace: 'Waiting for the lead to reconnect',
    paused: 'Paused while the lead is unavailable',
    'waiting-for-candidate': 'Waiting for an eligible lead',
    launching: 'Starting a replacement lead',
}
const commandLabels: Record<ConversationSessionCommand['kind'], string> = {
    promote: 'Change lead',
    'make-connected-lead': 'Make connected agent lead',
    steer: 'Steer work',
    'request-child': 'Start a helper',
    'claim-task': 'Claim work',
    'peer-message': 'Send a peer message',
    'request-tier-review': 'Request capability tier review',
    'resolve-tier-review': 'Complete capability tier review',
    'select-model-configuration': 'Select model configuration',
    delegate: 'Assign work',
    interrupt: 'Interrupt work',
    complete: 'Report completion',
    disconnect: 'Record disconnect',
    reconnect: 'Record reconnect',
    terminate: 'Stop',
    clear: 'Clear history',
    retry: 'Retry work',
}

export class WorkspaceConversationSessionPanel {
    readonly element: HTMLElement
    private readonly html: (...input: Parameters<ReturnType<typeof createDocumentHtml>>) => HTMLElement
    private readonly actionToggle: ReturnType<typeof createButton>
    private readonly startNew: HTMLButtonElement
    private readonly recipient: HTMLSelectElement
    private readonly recipientLabel: HTMLLabelElement
    private readonly lifecycle: HTMLElement
    private readonly feedback: HTMLElement
    private readonly detail: HTMLElement
    private readonly participantList: HTMLUListElement
    private readonly activityList: HTMLElement
    private readonly toolbar: HTMLElement
    private readonly files: HTMLElement
    private readonly approvals: HTMLElement
    private readonly confirmation: HTMLElement
    private readonly steering: HTMLFormElement
    private readonly instruction: HTMLTextAreaElement
    private readonly actionLabel: HTMLElement
    private opened = false
    private activityOpen = false
    private boundSession = ''
    private participantsSignature = ''
    private activitySignature = ''
    private approvalSignature = ''
    private pendingConfirmation?: ConfirmedCommand
    private steeringParticipant?: ConversationParticipant

    constructor(
        document: Document,
        private readonly session: WorkspaceConversationSession,
        newConversation: () => void,
    ) {
        const template = createDocumentHtml(document)
        this.html = (...input) => {
            const element = template(...input)

            if (Array.isArray(element))
                throw new Error('Expected one element in the session panel template.')

            return element
        }
        const html = this.html
        this.recipient = html`
            <select
                class="workspace-conversation-picker"
                aria-label="Message recipient"
                onchange=${() => session.selectRecipient(this.recipient.value)}
            ></select>
        ` as HTMLSelectElement
        this.recipientLabel = html`
            <label class="workspace-conversation-recipient">
                <span>To</span>${this.recipient}
            </label>
        ` as HTMLLabelElement
        this.actionToggle = createButton({
            document,
            label: 'Participants',
            className: 'workspace-conversation-text-action',
            onClick: this.toggleDetails,
        })
        this.startNew = this.button('New conversation', newConversation)
        this.lifecycle = html`
            <p
                class="workspace-conversation-session-status"
                role="status"
            ></p>
        `
        this.feedback = html`
            <p
                class="workspace-conversation-session-status"
                role="status"
            ></p>
        `
        this.participantList = html`
            <ul
                class="workspace-conversation-session-list"
                aria-label="Session participants"
            ></ul>
        ` as HTMLUListElement
        this.toolbar = html`<div class="workspace-conversation-session-actions"></div>`
        this.files = html`<div class="workspace-conversation-session-activity"></div>`
        this.confirmation = html`
            <div
                class="workspace-conversation-session-confirmation"
                hidden
            ></div>
        `
        this.actionLabel = html`<span></span>`
        this.instruction = html`
            <textarea
                rows="2"
                required
            ></textarea>
        ` as HTMLTextAreaElement
        this.steering = html`
            <form
                class="workspace-conversation-session-confirmation"
                onsubmit=${this.sendSteer}
                hidden
            >
                <label class="workspace-conversation-menu-field">${this.actionLabel}${this.instruction}</label>
                <div class="workspace-conversation-session-actions">
                    ${this.button(
                        'Send steering instruction',
                        () => {},
                        'submit',
                    )}
                    ${this.button('Cancel', () => this.clearAction())}
                </div>
            </form>
        ` as HTMLFormElement
        this.activityList = html`<div class="workspace-conversation-session-activity"></div>`
        this.approvals = html`
            <div
                class="workspace-conversation-session-activity"
                aria-label="Agent approval requests"
                role="region"
                hidden
            ></div>
        `
        this.detail = html`
            <div
                class="workspace-conversation-session-detail"
                onwheel=${(event: WheelEvent) => void (!event.ctrlKey && event.stopPropagation())}
                hidden
            >
                ${this.participantList}
                ${this.toolbar}
                ${this.files}
                ${this.steering}
                ${this.confirmation}
                ${this.activityList}
            </div>
        `
        this.element = html`
            <section
                class="workspace-conversation-session"
                aria-label="Agent session"
            >
                <div class="workspace-conversation-session-actions">
                    ${this.recipientLabel}
                    ${this.actionToggle.element}
                    ${this.startNew}
                </div>
                ${this.lifecycle}
                ${this.feedback}
                ${this.approvals}
                ${this.detail}
            </section>
        `
    }

    private button(
        label: string,
        action: () => void,
        type: 'button' | 'submit' = 'button',
    ): HTMLButtonElement {
        return this.html`
            <button
                type=${type}
                class="workspace-conversation-text-action"
                onclick=${action}
            >${label}</button>
        ` as HTMLButtonElement
    }

    render(
        conversationAssetId: string,
        enabled: boolean,
        busy: boolean,
        nativeRunActive: boolean,
    ): void {
        const status = this.session.status
        this.element.hidden = !enabled || !status

        if (
            !status
            || !enabled
        ) {
            this.renderApprovals(false)

            return
        }

        const identity = `${conversationAssetId}:${status.sessionGeneration}`

        if (this.boundSession !== identity) {
            this.boundSession = identity
            this.opened = false
            this.activityOpen = false
            this.activitySignature = ''
            this.participantsSignature = ''
            this.approvalSignature = ''
            this.approvals.replaceChildren()
            this.clearAction()
        }

        const active = status.lifecycle === 'active'
        const showAddress = active
            && (this.session.hasMultipleParticipants || Boolean(this.session.recipientParticipantId))
        const recovery = status.recovery
        const readOnly = busy || this.session.sending
        this.renderApprovals(active)

        this.recipientLabel.hidden = !showAddress
        this.recipient.disabled = readOnly
        this.startNew.hidden = status.lifecycle !== 'closed' && status.lifecycle !== 'cleared'
        this.startNew.disabled = readOnly
        this.lifecycle.textContent = active
            && recovery
            ? [recoveryLabels[recovery.state], recovery.reason].filter(Boolean).join('. ')
            : lifecycleLabels[status.lifecycle]
        this.lifecycle.hidden = !this.lifecycle.textContent
        this.feedback.textContent = this.session.feedback
        this.feedback.hidden = !this.feedback.textContent
        const unread = this.session.unreadReports
        this.actionToggle.setLabel(unread ? `Participants · ${unread} unread ${unread === 1 ? 'report' : 'reports'}` : 'Participants')
        this.actionToggle.element.ariaExpanded = String(this.opened)
        this.detail.hidden = !this.opened
        const signature = JSON.stringify(
            [this.session.participants, status.leadParticipantId, status.leadRevision, status.lifecycle, status.launchChoices, status.launchChoicesUnavailable, status.resourceClaims, status.hasMoreResourceClaims, readOnly, nativeRunActive, this.activityOpen, this.session.canOpenClaudeCode, this.session.openingClaudeCode],
        )

        if (signature !== this.participantsSignature) {
            this.participantsSignature = signature
            this.renderParticipants(nativeRunActive, readOnly)
            this.renderFileClaims()
        }

        this.recipient.value = this.session.recipientParticipantId ?? ''

        if (this.opened)
            this.renderActivity()

        for (const button of this.steering.querySelectorAll('button'))
            button.disabled = readOnly

        for (const button of this.confirmation.querySelectorAll('button'))
            button.disabled = readOnly
    }

    private launchControls(
        choice:ConversationLaunchChoice,
        readOnly:boolean,
    ):HTMLElement {
        const resources = choice.fileResources ?? []
        const selections = resources.map(resource => {
            const select = this.html`
                <select aria-label=${resource.label}>
                <option value="">No access</option>
                ${resource.accessModes.includes('read-only') ? this.html`<option value="read-only">Read only</option>` : null}
                ${resource.accessModes.includes('read-write') ? this.html`<option value="read-write">Read and write</option>` : null}
            </select>
            ` as HTMLSelectElement
            select.disabled = readOnly

            return {
                resource,
                select,
            }
        })
        const add = this.button(`Add ${choice.profileId} · ${choice.runnerId} · ${choice.authMode}`, () => {
            const grants:AgentFileGrantSelection[] = []

            for (const {
                resource,
                select,
            } of selections) {
                const access = select.value

                if (
                    (access === 'read-only' || access === 'read-write')
                    && resource.accessModes.includes(access)
                )
                    grants.push({
                        resourceId:resource.resourceId,
                        revision:resource.revision,
                        access,
                    })
            }

            void this.session.launch(choice, grants)
        })
        add.disabled = readOnly

        if (!selections.length)
            return add

        return this.html`
            <fieldset><legend>${choice.profileId} file access</legend>
            ${selections.map(({
                resource,
                select,
            }) => this.html`<label>${resource.label} ${select}</label>`)}
            ${add}</fieldset>
        `
    }

    private renderParticipants(
        nativeRunActive: boolean,
        readOnly: boolean,
    ): void {
        const status = this.session.status

        if (!status)
            return

        const html = this.html
        const active = status.lifecycle === 'active'
        const lead = this.session.lead
        const participants = this.session.historyRevoked ? [] : this.session.participants
        const selected = this.session.recipientParticipantId
        const availableRecipient = participants.some(
            participant => participant.participantId === selected && canAddressConversationParticipant(participant),
        )
        this.recipient.replaceChildren(
            html`<option value="">${lead ? `Lead · ${lead.displayName}` : 'Current lead'}</option>`,
            ...(selected
                && !availableRecipient
                ? [html`
                    <option
                        value=${selected}
                        disabled
                    >Recipient no longer available</option>
                `]
                : []),
            ...participants.filter(canAddressConversationParticipant).map(
                participant =>
                    html`<option value=${participant.participantId}>${participant.displayName} · ${participantLabels[participant.state]}</option>`,
            ),
        )
        this.participantList.replaceChildren(
            ...participants.map(participant => {
                const buttons: HTMLButtonElement[] = []
                const participantId = participant.participantId
                const isLead = participantId === status.leadParticipantId
                const available = participant.state === 'available'
                const working = participantId === CONVERSATION_DEFAULT_PARTICIPANT_ID ? nativeRunActive : Boolean(
                    participant.execution?.activeAttemptId,
                )
                const task = participant.execution?.activeTaskId

                if (
                    active
                    && available
                    && working
                    && participant.supportedOperations?.includes('steer')
                )
                    buttons.push(
                        this.button('Steer', () => this.beginSteer(participant)),
                    )

                if (
                    active
                    && available
                    && working
                    && participant.supportedOperations?.includes('interrupt')
                )
                    buttons.push(
                        this.button(
                            'Interrupt',
                            () => void this.session.send({
                                kind: 'interrupt',
                                participantId,
                                ...(task ? { taskId: task } : {}),
                            }),
                        ),
                    )

                if (
                    active
                    && canAddressConversationParticipant(participant)
                    && this.session.hasMultipleParticipants
                )
                    buttons.push(
                        this.button(
                            'Stop agent',
                            () => this.confirm({
                                kind: 'terminate',
                                participantId,
                            }),
                        ),
                    )

                if (
                    active
                    && canAddressConversationParticipant(participant)
                    && this.session.canOpenPreferences
                )
                    buttons.push(
                        this.button('Preferences', () => this.session.openPreferences(participant)),
                    )

                for (const button of buttons)
                    button.disabled = readOnly

                return html`
                    <li class="workspace-conversation-participant">
                        <span>${participant.displayName} · ${isLead ? 'Lead · ' : ''}${participantLabels[participant.state]}</span>
                        ${participant.launchReason ? html`
                            <p>${launchReasons[participant.launchReason] ?? "The runner has not confirmed this launch."}</p>
                        ` : null}
                        <div class="workspace-conversation-session-actions">${buttons}</div>
                    </li>
                `
            }),
        )
        const controls: HTMLButtonElement[] = []

        if (active)
            controls.push(
                this.button('Stop session', () => this.confirm({ kind: 'terminate' })),
            )

        if (
            active
            || status.lifecycle === 'closed'
        )
            controls.push(
                this.button('Clear session history', () => this.confirm({ kind: 'clear' })),
            )

        if (!this.session.historyRevoked)
            controls.push(
                this.button(this.activityOpen ? 'Refresh activity' : 'View activity', this.openActivity),
            )

        for (const button of controls)
            button.disabled = readOnly

        if (this.session.canOpenClaudeCode) {
            const openClaude = this.button('Open Claude Code', () => void this.session.openClaudeCode())
            openClaude.disabled = readOnly || this.session.openingClaudeCode
            controls.unshift(openClaude)
        }

        const launchUnavailable = active && status.launchChoicesUnavailable
        const launches = active
            && !launchUnavailable
            ? (status.launchChoices ?? []).map(choice => this.launchControls(choice, readOnly))
            : []

        if (launchUnavailable) {
            const refresh = this.button('Refresh runner profiles', () => void this.session.refresh())
            const hint = html`<p role="status">Runner profiles are temporarily unavailable.</p>`
            this.toolbar.replaceChildren(
                hint,
                refresh,
                ...controls,
            )

            return
        }

        this.toolbar.replaceChildren(...launches, ...controls)
    }

    private renderApprovals(active: boolean): void {
        const pending = active ? this.session.approvals.filter(approval => approval.expiresAt > Date.now()) : []
        this.approvals.hidden = !pending.length
        const names = new Map(
            this.session.participants.map(participant => [participant.participantId, participant.displayName]),
        )
        const signature = pending.length ? JSON.stringify(
            pending.map(approval => [approval, names.get(approval.participantId)]),
        ) : ''

        if (signature !== this.approvalSignature) {
            this.approvalSignature = signature
            const activeElement = this.approvals.ownerDocument.activeElement
            const focused = this.approvals.contains(activeElement) ? activeElement?.closest<HTMLButtonElement>('button[data-approval-id]') : undefined
            const approvalId = focused?.dataset.approvalId
            const decision = focused?.dataset.approvalDecision
            const html = this.html
            const rows = pending.map(approval => {
                const owner = names.get(approval.participantId) ?? approval.participantId
                const action = approval.kind === 'composition-change'
                    ? 'Review composition change'
                    : approval.kind === 'command-execution'
                        ? 'Run a command'
                        : 'Change files'
                const expires = new Date(approval.expiresAt).toLocaleTimeString()
                const details = approval.operationDetails

                return html`
                    <li>
                        <strong>${owner} · ${action}</strong>
                        <pre class="workspace-conversation-approval-preview">${approval.preview}</pre>
                        ${details ? html`
                            <details>
                                <summary>Inspect operation</summary>
                                ${details.kind === 'composition-change'
                                    ? html`
                                        <pre class="workspace-conversation-approval-preview">${details.proposal}</pre>
                                    `
                                    : details.kind === 'script'
                                        ? html`
                                            <div>
                                            <h4>Shell script</h4>
                                            <pre class="workspace-conversation-approval-preview">${details.script}</pre>
                                            <h4>Input in /scratch/input.txt</h4>
                                            <pre class="workspace-conversation-approval-preview">${details.input}</pre>
                                            </div>
                                        `
                                        : html`
                                            <div>
                                            <h4>Contents of /scratch/${details.name}</h4>
                                            <pre class="workspace-conversation-approval-preview">${details.text}</pre>
                                            </div>
                                        `}
                            </details>
                        ` : null}
                        <p>Expires at ${expires}</p>
                        <div class="workspace-conversation-session-actions">
                            ${(['allow', 'deny'] as const).map(
                                answer => html`
                                    <button
                                        type="button"
                                        class="workspace-conversation-text-action"
                                        data-approval-id=${approval.approvalId}
                                        data-approval-decision=${answer}
                                        onclick=${() => void this.session.respondToApproval(approval.approvalId, answer)}
                                    >${answer === 'allow' ? 'Allow' : 'Deny'}</button>
                                `,
                            )}
                        </div>
                    </li>
                `
            })

            if (rows.length)
                this.approvals.replaceChildren(html`<h3>Approval requested</h3>`, html`<ul class="workspace-conversation-session-list">${rows}</ul>`)
            else
                this.approvals.replaceChildren()

            if (
                approvalId
                && decision
                && !this.session.sending
            )
                Array.from(
                    this.approvals.querySelectorAll('button'),
                ).find(button => button.dataset.approvalId === approvalId && button.dataset.approvalDecision === decision)?.focus()
        }

        for (const button of this.approvals.querySelectorAll('button'))
            button.disabled = this.session.sending
    }

    private renderFileClaims(): void {
        const status = this.session.status
        const claims = status?.resourceClaims ?? []
        this.files.hidden = !claims.length && !status?.hasMoreResourceClaims

        if (this.files.hidden) {
            this.files.replaceChildren()

            return
        }

        const html = this.html
        const rows = claims.map(claim => {
            const owner = this.session.participants.find(participant => participant.participantId === claim.participantId)
            const access = claim.access === 'read-only' ? 'Read only' : 'Read and write'

            return html`
                <li>
                    <strong>${owner?.displayName ?? claim.participantId}</strong>
                    <p>${claim.resourceId} · ${claim.runnerId}</p>
                    <p>${access} · ${claimLabels[claim.state]}</p>
                </li>
            `
        })
        this.files.replaceChildren(
            html`<h3>File grants in use</h3>`,
            html`<ul class="workspace-conversation-session-list">${rows}</ul>`,
            ...(status?.hasMoreResourceClaims ? [html`<p>Additional file grants are in use.</p>`] : []),
        )
    }

    private renderActivity(): void {
        const status = this.session.status
        const html = this.html

        if (
            !this.activityOpen
            || !status
            || this.session.historyRevoked
        ) {
            this.activityList.hidden = true

            return
        }

        this.activityList.hidden = false
        const signature = JSON.stringify(
            [this.session.activity, this.session.reports, status.outstandingTasks, status.hasMoreTasks, status.effects, status.hasMoreEffects, this.session.readingActivity],
        )

        if (signature === this.activitySignature)
            return

        this.activitySignature = signature
        const display = (participantId: string) =>
            this.session.participants.find(participant => participant.participantId === participantId)?.displayName ?? participantId
        const activity = html`
            <div>
                <h3>Outstanding assignments</h3>
                <ul class="workspace-conversation-session-list">${status.outstandingTasks.map(
                    task =>
                        html`
                            <li>${display(task.delegatorParticipantId)} assigned work to ${display(task.assigneeParticipantId)} · ${taskLabels[task.state]}</li>
                        `,
                )}</ul>
                ${status.hasMoreTasks ? html`<p>Additional tasks are recorded in session activity.</p>` : null}
                ${!status.outstandingTasks.length ? html`<p>No outstanding assignments.</p>` : null}
                ${
                    status.effects?.length ? Array.from(
                        html`
                            <div>
                            <h3>Tool effects</h3>
                        <ul class="workspace-conversation-session-list">${status.effects.map(
                            effect =>
                            html`
                                <li>
                                    <strong>${display(effect.participantId)} · ${effect.toolName}</strong>
                                    <p>${effect.state === 'outcome-unknown'
                                        ? 'Effect outcome is uncertain'
                                        : effect.state === 'failed'
                                            ? 'Tool reported a failure'
                                            : 'Applied'}</p>
                                    ${effect.resources.length ? html`<p>${effect.resources.join(', ')}</p>` : null}
                                </li>
                            `,
                        )}</ul>
                        ${status.hasMoreEffects ? html`<p>This view shows a limited list of effects.</p>` : null}
                            </div>
                        `.childNodes,
                    ) : []
                }
                <h3>Reports</h3>
                <ul class="workspace-conversation-session-list">${(this.session.reports?.reports ?? []).map(
                    report =>
                        html`
                            <li><strong>${display(report.reporterParticipantId)} to ${display(report.delegatorParticipantId)}</strong><p>${report.summary}</p></li>
                        `,
                )}</ul>
                ${this.session.reports?.cursor ? this.button('More reports', () => void this.session.loadReports(true, true)) : null}
                ${this.session.reports
                    && !this.session.reports.reports.length
                    ? html`<p>No reports yet.</p>`
                    : null}
                <h3>Activity</h3>
                <ul class="workspace-conversation-session-list">${(this.session.activity?.commands ?? []).map(
                    record =>
                        html`
                            <li>${commandLabels[record.command.kind]} requested by ${record.actor.kind === 'user' ? 'a workspace user' : display(record.actor.participantId)}</li>
                        `,
                )}</ul>
                ${this.session.activity?.cursor ? this.button('More activity', () => void this.session.loadActivity(true)) : null}
                ${this.session.readingActivity ? html`<p role="status">Loading activity...</p>` : null}
            </div>
        `
        this.activityList.replaceChildren(...Array.from(activity.childNodes))
    }

    private readonly toggleDetails = (): void => {
        this.opened = !this.opened
        this.detail.hidden = !this.opened
        this.actionToggle.element.ariaExpanded = String(this.opened)

        if (!this.opened)
            this.clearAction()
        else {
            void this.session.refresh()
            this.renderActivity()
        }
    }

    private readonly openActivity = (): void => {
        void this.session.refresh()
        this.activityOpen = true
        this.renderActivity()
        void this.session.loadActivity()
        void this.session.loadReports(false, true)
    }

    private beginSteer(participant: ConversationParticipant): void {
        this.clearAction()
        this.steeringParticipant = participant
        this.actionLabel.textContent = `Steer ${participant.displayName}`
        this.steering.hidden = false
        this.instruction.focus()
    }

    private readonly sendSteer = (event: SubmitEvent): void => {
        event.preventDefault()
        const participant = this.steeringParticipant
        const instruction = this.instruction.value.trim()

        if (
            !participant
            || !instruction
        )
            return

        const task = participant.execution?.activeTaskId
        void this.session.send({
            kind: 'steer',
            participantId: participant.participantId,
            instruction,
            ...(task ? { taskId: task } : {}),
        })
        this.clearAction()
    }

    private confirm(command: ConfirmedCommand): void {
        this.clearAction()
        this.pendingConfirmation = command
        const html = this.html
        const clear = command.kind === 'clear'
        const question = clear
            ? 'Clear saved messages and reports and stop this session’s work?'
            : command.participantId
                ? 'Stop this participant and its spawned agents?'
                : 'Stop this session and its spawned agents?'
        const confirm = this.button(clear ? 'Clear history' : 'Confirm stop', () => {
            if (this.pendingConfirmation)
                void this.session.send(this.pendingConfirmation)

            this.clearAction()
        })
        this.confirmation.replaceChildren(
            html`<p>${question}</p>`,
            html`<div class="workspace-conversation-session-actions">${confirm}${this.button('Cancel', () => this.clearAction())}</div>`,
        )
        this.confirmation.hidden = false
        confirm.focus()
    }

    private clearAction(): void {
        this.pendingConfirmation = undefined
        this.confirmation.hidden = true
        this.confirmation.replaceChildren()
        this.steeringParticipant = undefined
        this.steering.hidden = true
        this.instruction.value = ''
    }

    destroy(): void {
        this.clearAction()
        this.actionToggle.destroy()
        this.approvalSignature = ''
        this.approvals.replaceChildren()
        this.element.remove()
    }
}
