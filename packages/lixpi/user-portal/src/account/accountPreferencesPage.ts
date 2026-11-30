import {
    createUserService,
    type BrowserAgentConnection,
    type BrowserAgentTerminal,
    type UserStateStore,
    type WebClientUserService,
} from '@lixpi/auth-client'
import {
    createConversationSettings,
    LoadingStatus,
    type AccountAgentPreferences,
    type AccountPreferences,
    type AccountPreferencesUpdate,
} from '@lixpi/constants'
import {
    themePresets,
    lixpiLightTheme,
} from '@lixpi/themes'
import { claudeIcon } from '@lixpi/ui-kit/svg'
import { createGentelellaPage } from '@lixpi/ui-kit-gentelella/components/page'
import { createGentelellaPageHeader } from '@lixpi/ui-kit-gentelella/components/page-header'
import {
    createGentelellaButton,
    type GentelellaButtonInstance,
} from '@lixpi/ui-kit-gentelella/components/button'
import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import { CodexConnectionSettings } from './codexConnectionSettings.ts'
import { AgentModelConfigurationPreferences } from './agentModelConfigurationPreferences.ts'
import { AgentOrchestrationPreferences } from './agentOrchestrationPreferences.ts'
import {
    type UserPortalModuleContext,
} from '../types.ts'

type AccountPreferencesPageConfig = Pick<UserPortalModuleContext, 'userStore' | 'getToken' | 'nats' | 'browserAgent' | 'desktopClaude' | 'codexAccount'> & {
    document?: Document
}

const themeLabels: Record<string, string> = {
    'lixpi-light': 'Lixpi Light',
    'one-dark-pro-mariana': 'One Dark Pro Mariana',
}
const defaultAgent = createConversationSettings()
const defaultAppearance = lixpiLightTheme.name
const claudeAccountPollMs = 5_000
const claudeAccountUnavailable = 'Could not check the Claude Code connection.'
const claudeSignInExpired = 'This Claude Code sign-in has expired. Select Connect Claude Code to try again.'

class AccountPreferencesPage {
    readonly el: HTMLDivElement

    private readonly user: WebClientUserService
    private readonly store: UserStateStore
    private readonly appearance: HTMLSelectElement
    private readonly contextMode: HTMLSelectElement
    private readonly midRunPolicy: HTMLSelectElement
    private readonly appearanceSave: GentelellaButtonInstance
    private readonly agentSave: GentelellaButtonInstance
    private readonly appearanceStatus: HTMLParagraphElement
    private readonly agentStatus: HTMLParagraphElement
    private readonly loadError: HTMLParagraphElement
    private readonly unsubscribe: () => void
    private readonly appearanceForm: HTMLFormElement
    private readonly agentForm: HTMLFormElement
    private readonly orchestration: AgentOrchestrationPreferences
    private readonly modelConfiguration: AgentModelConfigurationPreferences
    private readonly browserAgent?: BrowserAgentConnection
    private readonly codexSettings: CodexConnectionSettings
    private readonly claudeButton: GentelellaButtonInstance
    private readonly claudeTerminalButton: GentelellaButtonInstance
    private readonly claudeStatus: HTMLParagraphElement
    private claudeLaunch?: AbortController
    private claudeTerminal?: BrowserAgentTerminal
    private claudeTerminalExpiry?: ReturnType<typeof setTimeout>
    private claudeUserId?: string
    private claudeAccountRead?: AbortController
    private claudeAccountPoll?: ReturnType<typeof setTimeout>
    private claudePendingUntil?: number
    private claudeConnected = false
    private saved: AccountPreferences = {}
    private appearanceDirty = false
    private agentDirty = false
    private saving = false
    private destroyed = false

    constructor(config: AccountPreferencesPageConfig) {
        const document = config.document ?? globalThis.document
        const html = createDocumentHtml(document)
        this.store = config.userStore
        this.browserAgent = config.browserAgent ?? config.desktopClaude
        this.user = createUserService({
            getToken: config.getToken,
            requestClient: config.nats,
            store: this.store,
        })
        this.modelConfiguration = new AgentModelConfigurationPreferences(
            document,
            this.user,
            this.store,
        )
        this.orchestration = new AgentOrchestrationPreferences(
            document,
            this.user,
            this.store,
        )
        const header = createGentelellaPageHeader({
            document,
            title: 'Preferences',
        })
        const themeOptions = themePresets.map(
            theme => html`
                <option value=${theme.name}>${themeLabels[theme.name] ?? theme.name} (${theme.colorScheme})</option>
            `,
        )
        this.appearance = html`
            <select
                className="form-control"
                aria-describedby="user-portal-appearance-description"
            >
                ${themeOptions}
                <option value="system">Follow device</option>
            </select>
        ` as HTMLSelectElement
        this.contextMode = html`
            <select
                className="form-control"
                aria-describedby="user-portal-context-mode-description"
            >
                <option value="explicit">Explicit</option>
                <option value="discovery">Discovery</option>
                <option value="mixed">Mixed</option>
            </select>
        ` as HTMLSelectElement
        this.midRunPolicy = html`
            <select
                className="form-control"
                aria-describedby="user-portal-mid-run-policy-description"
            >
                <option value="steer">Steer the current run</option>
                <option value="stop-first">Stop and start a new run</option>
                <option value="queue">Queue for later</option>
            </select>
        ` as HTMLSelectElement
        this.appearanceSave = createGentelellaButton({
            document,
            label: 'Save appearance',
            type: 'submit',
            variant: 'primary',
        })
        this.agentSave = createGentelellaButton({
            document,
            label: 'Save agent behavior',
            type: 'submit',
            variant: 'primary',
        })
        this.appearanceStatus = html`
            <p
                className="user-portal-preference-status"
                role="status"
            ></p>
        ` as HTMLParagraphElement
        this.agentStatus = html`
            <p
                className="user-portal-preference-status"
                role="status"
            ></p>
        ` as HTMLParagraphElement
        this.loadError = html`
            <p
                className="user-portal-state"
                role="alert"
                hidden
            >Preferences could not be loaded. Reload the page to try again.</p>
        ` as HTMLParagraphElement
        this.appearanceForm = html`
            <form
                className="user-portal-preference-form"
                onsubmit=${this.saveAppearance}
            >
                <h2>Appearance</h2>
                <label className="user-portal-preference-field">
                    <span>Theme</span>
                    <span id="user-portal-appearance-description">Applies to the workspace and account portal on every device.</span>
                    ${this.appearance}
                </label>
                <div className="user-portal-preference-actions">
                    ${this.appearanceSave.el}
                    ${this.appearanceStatus}
                </div>
            </form>
        ` as HTMLFormElement
        this.agentForm = html`
            <form
                className="user-portal-preference-form"
                onsubmit=${this.saveAgent}
            >
                <h2>Agent behavior</h2>
                <p className="user-portal-section-description">Changes apply when you send your next message. Running turns keep their accepted context.</p>
                <label className="user-portal-preference-field">
                    <span>Workspace context</span>
                    <span id="user-portal-context-mode-description">Explicit uses references and conversation context. Discovery can search accessible workspace content. Mixed combines both.</span>
                    ${this.contextMode}
                </label>
                <label className="user-portal-preference-field">
                    <span>Message during a run</span>
                    <span id="user-portal-mid-run-policy-description">Choose what happens when you send another message while the agent is working.</span>
                    ${this.midRunPolicy}
                </label>
                <div className="user-portal-preference-actions">
                    ${this.agentSave.el}
                    ${this.agentStatus}
                </div>
            </form>
        ` as HTMLFormElement
        this.codexSettings = new CodexConnectionSettings(document, config.codexAccount)
        this.claudeButton = createGentelellaButton({
            document,
            label: 'Connect Claude Code',
            type: 'button',
            onClick: () => void this.connectClaude(),
        })
        this.claudeTerminalButton = createGentelellaButton({
            document,
            label: 'Open Claude Code terminal',
            type: 'button',
            onClick: () => this.finishClaudeInTerminal(),
        })
        this.claudeTerminalButton.el.hidden = true
        this.claudeStatus = html`
            <p
                className="user-portal-preference-status"
                role="status"
            ></p>
        ` as HTMLParagraphElement
        const claude = html`
            <section
                className="user-portal-preference-form"
                hidden
            >
                <p className="user-portal-section-description user-portal-provider-description">
                    <span
                        className="user-portal-provider-icon"
                        aria-hidden="true"
                        innerHTML=${claudeIcon}
                    ></span>
                    Claude Code sessions reuse the sign-in for this Lixpi account.
                </p>
                <div className="user-portal-preference-actions">
                    ${this.claudeButton.el}
                    ${this.claudeTerminalButton.el}
                    ${this.claudeStatus}
                </div>
            </section>
        ` as HTMLElement
        this.el = createGentelellaPage({
            document,
            content: [
                header.el,
                html`
                    <div className="user-portal-preferences">
                        ${this.loadError}
                        ${this.appearanceForm}
                        ${this.agentForm}
                        ${claude}
                        ${this.codexSettings.el}
                        ${this.orchestration.el}
                        ${this.modelConfiguration.el}
                    </div>
                ` as HTMLDivElement,
            ],
        }).el
        this.appearance.addEventListener('change', this.changeAppearance)
        this.agentForm.addEventListener('change', this.changeAgent)
        document.defaultView?.addEventListener('focus', this.refreshClaudeAccount)
        this.unsubscribe = this.store.subscribe(state => {
            this.saved = state.data.preferences ?? {}
            const ready = state.meta.loadingStatus === LoadingStatus.success && Boolean(state.data.userId)
            this.appearanceForm.hidden = !ready
            this.agentForm.hidden = !ready
            this.codexSettings.update(ready ? state.data.userId : undefined)
            claude.hidden = !ready || !this.browserAgent?.available

            const claudeUserId = ready ? state.data.userId : undefined

            if (this.claudeUserId !== claudeUserId) {
                this.resetClaudeConnection()
                this.claudeUserId = claudeUserId
                this.refreshClaudeAccount()
            }

            this.loadError.hidden = state.meta.loadingStatus !== LoadingStatus.error

            if (!this.appearanceDirty)
                this.appearance.value = this.saved.appearance ?? defaultAppearance

            if (!this.agentDirty) {
                this.contextMode.value = this.saved.agent?.contextMode ?? defaultAgent.contextMode
                this.midRunPolicy.value = this.saved.agent?.midRunPolicy ?? defaultAgent.midRunPolicy
            }

            this.reflectSaveState()
        })
    }

    private resetClaudeConnection(): void {
        this.claudeLaunch?.abort()
        this.claudeLaunch = undefined
        this.claudeAccountRead?.abort()
        this.claudeAccountRead = undefined
        clearTimeout(this.claudeAccountPoll)
        this.claudePendingUntil = undefined
        this.claudeConnected = false
        this.setClaudeTerminal()
        this.claudeStatus.textContent = ''
    }

    private readonly refreshClaudeAccount = (): void => void this.readClaudeAccount()

    private async readClaudeAccount(): Promise<void> {
        if (
            !this.browserAgent?.available
            || !this.browserAgent.account
            || !this.claudeUserId
            || this.claudeAccountRead
            || this.destroyed
        )
            return

        clearTimeout(this.claudeAccountPoll)
        const read = new AbortController()
        this.claudeAccountRead = read

        try {
            const state = await this.browserAgent.account(read.signal)

            if (read.signal.aborted)
                return

            if (state === 'signed-in') {
                this.claudeConnected = true
                this.claudePendingUntil = undefined
                this.claudeLaunch?.abort()
                this.setClaudeTerminal()
                this.claudeStatus.textContent = 'Claude Code is connected.'
            } else if (
                this.claudePendingUntil !== undefined
                && Date.now() >= this.claudePendingUntil
            ) {
                this.claudePendingUntil = undefined
                this.claudeStatus.textContent = claudeSignInExpired
            } else if (
                this.claudeConnected
                || !this.claudeStatus.textContent
                || this.claudeStatus.textContent === claudeAccountUnavailable
            ) {
                this.claudeConnected = false
                this.claudeButton.el.hidden = false
                this.claudeStatus.textContent = 'Claude Code is signed out.'
            }
        } catch {
            if (
                !read.signal.aborted
                && !this.claudeStatus.textContent
            )
                this.claudeStatus.textContent = claudeAccountUnavailable
        } finally {
            if (this.claudeAccountRead === read) {
                this.claudeAccountRead = undefined
                this.scheduleClaudeAccountCheck()
            }
        }
    }

    private scheduleClaudeAccountCheck(): void {
        clearTimeout(this.claudeAccountPoll)
        const remaining = this.claudePendingUntil === undefined ? 0 : this.claudePendingUntil - Date.now()

        if (
            !this.browserAgent?.account
            || this.claudeConnected
            || this.destroyed
            || (!this.claudeLaunch && remaining <= 0)
        )
            return

        this.claudeAccountPoll = setTimeout(this.refreshClaudeAccount, remaining > 0 ? Math.min(claudeAccountPollMs, remaining) : claudeAccountPollMs)
    }

    private setClaudeTerminal(terminal?: BrowserAgentTerminal): void {
        clearTimeout(this.claudeTerminalExpiry)
        this.claudeTerminal = terminal
        this.claudeTerminalButton.el.hidden = !terminal
        this.claudeButton.el.hidden = this.claudeConnected
        this.claudeButton.setDisabled(
            Boolean(this.claudeLaunch || terminal),
        )

        if (terminal) {
            this.claudeTerminalExpiry = setTimeout(
                () => {
                    this.setClaudeTerminal()
                    this.claudeStatus.textContent = claudeSignInExpired
                },
                Math.max(0, terminal.expiresAt - Date.now()),
            )
        }
    }

    private finishClaudeInTerminal(): void {
        const terminal = this.claudeTerminal

        if (
            !terminal
            || this.destroyed
        )
            return

        try {
            terminal.open()
            this.claudePendingUntil = terminal.leaseExpiresAt ?? terminal.expiresAt
            this.claudeLaunch?.abort()
            this.setClaudeTerminal()
            this.claudeStatus.textContent = 'If Claude gives you a sign-in code, paste it into the Claude Code terminal.'
            this.refreshClaudeAccount()
        } catch (error) {
            this.claudeStatus.textContent = this.browserAgent?.failureMessage?.(error) ?? 'Could not open the Claude Code terminal. Try again.'
        }
    }

    private async connectClaude(): Promise<void> {
        if (
            !this.browserAgent?.available
            || this.claudeLaunch
            || this.claudeTerminal
            || this.claudeConnected
            || !this.claudeUserId
            || this.destroyed
        )
            return

        const launch = new AbortController()
        this.claudeLaunch = launch
        this.claudeButton.setDisabled(true)
        this.claudeStatus.textContent = 'Opening the Claude sign-in page…'
        this.scheduleClaudeAccountCheck()

        try {
            await this.browserAgent.open(
                launch.signal,
                {
                    onTerminal: terminal => {
                        if (!launch.signal.aborted) {
                            this.claudePendingUntil = terminal?.expiresAt
                            this.setClaudeTerminal(terminal)
                            this.scheduleClaudeAccountCheck()
                        }
                    },
                },
            )

            if (!launch.signal.aborted)
                this.claudeStatus.textContent = 'Continue in the Claude sign-in tab. If Claude gives you a code, paste it into the terminal.'
        } catch (error) {
            if (!launch.signal.aborted)
                this.claudeStatus.textContent = this.browserAgent.failureMessage?.(error) ?? 'Could not open Claude Code. Try again.'
        } finally {
            if (this.claudeLaunch === launch) {
                this.claudeLaunch = undefined
                this.claudeButton.setDisabled(
                    Boolean(this.claudeTerminal),
                )
                this.scheduleClaudeAccountCheck()
            }
        }
    }

    private readonly changeAppearance = (): void => {
        this.appearanceDirty = this.appearance.value !== (this.saved.appearance ?? defaultAppearance)
        this.appearanceStatus.textContent = ''
        this.reflectSaveState()
    }

    private readonly changeAgent = (): void => {
        this.agentDirty = this.contextMode.value !== (this.saved.agent?.contextMode ?? defaultAgent.contextMode)
            || this.midRunPolicy.value !== (this.saved.agent?.midRunPolicy ?? defaultAgent.midRunPolicy)
        this.agentStatus.textContent = ''
        this.reflectSaveState()
    }

    private readonly saveAppearance = (event: SubmitEvent): void => {
        event.preventDefault()

        if (this.appearanceDirty)
            void this.save(
                { appearance: this.appearance.value },
                this.appearanceSave,
                this.appearanceStatus,
            )
    }

    private readonly saveAgent = (event: SubmitEvent): void => {
        event.preventDefault()

        if (
            this.agentDirty
            || !this.saved.agent
        )
            void this.save(
                { agent: {
                    contextMode: this.contextMode.value as AccountAgentPreferences['contextMode'],
                    midRunPolicy: this.midRunPolicy.value as AccountAgentPreferences['midRunPolicy'],
                } },
                this.agentSave,
                this.agentStatus,
            )
    }

    private async save(
        preferences: AccountPreferencesUpdate,
        button: GentelellaButtonInstance,
        status: HTMLParagraphElement,
    ): Promise<void> {
        if (
            this.saving
            || this.store.getMeta('loadingStatus') !== LoadingStatus.success
        )
            return

        this.saving = true
        button.setBusy(true)
        status.textContent = ''
        this.reflectSaveState()

        try {
            await this.user.updatePreferences(preferences)

            if (preferences.appearance)
                this.changeAppearance()
            else
                this.changeAgent()

            status.textContent = 'Saved'
        } catch {
            status.textContent = 'Could not save. Try again.'
        } finally {
            this.saving = false

            if (!this.destroyed) {
                button.setBusy(false)
                this.reflectSaveState()
            }
        }
    }

    private reflectSaveState(): void {
        this.appearance.disabled = this.saving
        this.contextMode.disabled = this.saving
        this.midRunPolicy.disabled = this.saving
        this.appearanceSave.setDisabled(this.saving || !this.appearanceDirty)
        this.agentSave.setDisabled(this.saving || (!this.agentDirty && Boolean(this.saved.agent)))
    }

    destroy(): void {
        this.destroyed = true
        this.unsubscribe()
        this.appearance.removeEventListener('change', this.changeAppearance)
        this.agentForm.removeEventListener('change', this.changeAgent)
        this.appearanceSave.destroy()
        this.agentSave.destroy()
        this.el.ownerDocument.defaultView?.removeEventListener('focus', this.refreshClaudeAccount)
        this.resetClaudeConnection()
        this.codexSettings.destroy()
        this.claudeButton.destroy()
        this.claudeTerminalButton.destroy()
        this.orchestration.destroy()
        this.modelConfiguration.destroy()
        this.el.remove()
    }
}

export const createAccountPreferencesPage = (config: AccountPreferencesPageConfig): AccountPreferencesPage => new AccountPreferencesPage(config)
