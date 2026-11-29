import {
    LoadingStatus,
    sameAgentOrchestrationSession,
    type AccountAgentOrchestration,
    type AccountAgentOrchestrationContent,
    type AgentHelperLaunchGrant,
    type AgentHelperLaunchPolicy,
    type AgentHelperLaunchProfile,
    type AgentOrchestrationDefaults,
    type AgentOrchestrationOptions,
    type AgentOrchestrationOverride,
    type AgentOrchestrationParticipantScope,
    type ConversationParticipantHarness,
} from '@lixpi/constants'
import {
    type UserStateStore,
    type WebClientUserService,
} from '@lixpi/auth-client'
import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import { createGentelellaButton } from '@lixpi/ui-kit-gentelella/components/button'

type Scope = AgentOrchestrationOverride['scope']
type Profile = AgentOrchestrationOptions['profiles'][number]

const emptyPreferences: AccountAgentOrchestration = {
    revision: 0,
    defaults: {},
    overrides: [],
    launchGrants: [],
}
const emptyOptions: AgentOrchestrationOptions = {
    enrollmentAvailable: false,
    profiles: [],
    tiers: [],
}
const harnesses: ReadonlyArray<{
    id: ConversationParticipantHarness
    label: string
}> = [
    {
        id: 'lixpi',
        label: 'Lixpi',
    },
    {
        id: 'claude-code',
        label: 'Claude Code',
    },
    {
        id: 'codex',
        label: 'Codex',
    },
    {
        id: 'custom',
        label: 'Custom agents',
    },
]
const saveMessages: Record<string, string> = {
    ACCOUNT_RUNNER_ENROLLMENT_UNAVAILABLE: 'Runner enrollment is unavailable for this account.',
    ACCOUNT_RUNNER_PROFILE_UNAVAILABLE: 'That runner profile is no longer available to this account.',
    ACCOUNT_PARTICIPANT_UNAVAILABLE: 'Access to that agent or session has changed. Open preferences from its conversation again.',
    ACCOUNT_MODEL_TIER_UNAVAILABLE: 'A selected capability tier is no longer available in the model catalog.',
}
const scopeKey = (scope: Scope): string => JSON.stringify(scope)
const profileKey = (profile: Pick<Profile, 'runnerId' | 'profileId'>): string => JSON.stringify([profile.runnerId, profile.profileId])
const profileLabel = (profile: Profile): string => `${profile.profileId} (${profile.runnerId})`

const readParticipantScope = (urlSearch: string): AgentOrchestrationParticipantScope | undefined => {
    const query = new URLSearchParams(urlSearch)
    const organizationId = query.get('organizationId')
    const workspaceId = query.get('workspaceId')
    const conversationAssetId = query.get('conversationAssetId')
    const participantId = query.get('participantId')
    const sessionGeneration = Number(
        query.get('sessionGeneration'),
    )

    if (
        !organizationId
        || !workspaceId
        || !conversationAssetId
        || !participantId
        || !Number.isSafeInteger(sessionGeneration)
        || sessionGeneration < 1
    )
        return undefined

    return {
        kind: 'participant',
        organizationId,
        workspaceId,
        conversationAssetId,
        sessionGeneration,
        participantId,
    }
}

export class AgentOrchestrationPreferences {
    readonly el: HTMLDivElement

    private readonly html: ReturnType<typeof createDocumentHtml>
    private readonly linkedParticipant: AgentOrchestrationParticipantScope | undefined
    private readonly linkedParticipantLabel: string | undefined
    private readonly unsubscribe: () => void
    private readonly scope: HTMLSelectElement
    private readonly placement: HTMLSelectElement
    private readonly authMode: HTMLSelectElement
    private readonly recovery: HTMLSelectElement
    private readonly clarification: HTMLSelectElement
    private readonly heartbeatSeconds: HTMLInputElement
    private readonly heartbeatMisses: HTMLInputElement
    private readonly grace: HTMLInputElement
    private readonly graceField: HTMLLabelElement
    private readonly harnessFilter: HTMLSelectElement
    private readonly tierFilter: HTMLSelectElement
    private readonly takeoverFilters: HTMLDivElement
    private readonly form: HTMLFormElement
    private readonly status: HTMLParagraphElement
    private readonly enrollmentStatus: HTMLParagraphElement
    private readonly grantForm: HTMLFormElement
    private readonly grantProfile: HTMLSelectElement
    private readonly grantPurpose: HTMLSelectElement
    private readonly grantLimit: HTMLInputElement
    private readonly grantList: HTMLUListElement
    private readonly savedGrants: HTMLElement
    private readonly helperForm: HTMLFormElement
    private readonly helperProfiles: HTMLSelectElement
    private readonly helperLaunchLimit: HTMLInputElement
    private readonly helperDepthLimit: HTMLInputElement
    private readonly helperStatus: HTMLParagraphElement
    private readonly save: ReturnType<typeof createGentelellaButton>
    private readonly discard: ReturnType<typeof createGentelellaButton>
    private readonly grant: ReturnType<typeof createGentelellaButton>
    private readonly helperSave: ReturnType<typeof createGentelellaButton>
    private readonly helperDiscard: ReturnType<typeof createGentelellaButton>
    private saved = emptyPreferences
    private options = emptyOptions
    private scopes: Scope[] = []
    private helperChoices = new Map<string, AgentHelperLaunchProfile>()
    private optionsUserId = ''
    private editedRevision = 0
    private baseline = ''
    private helperBaseline = ''
    private dirty = false
    private helperDirty = false
    private stale = false
    private busy = false
    private destroyed = false

    constructor(
        document: Document,
        private readonly user: WebClientUserService,
        store: UserStateStore,
    ) {
        const html = createDocumentHtml(document)
        this.html = html
        const search = document.defaultView?.location.search ?? ''
        this.linkedParticipant = readParticipantScope(search)
        this.linkedParticipantLabel = new URLSearchParams(search).get('participantName') ?? this.linkedParticipant?.participantId

        this.scope = html`
            <select
                className="form-control"
                onchange=${this.selectScope}
            ></select>
        ` as HTMLSelectElement
        this.placement = html`
            <select
                className="form-control"
                name="launch-placement"
            >
                <option value="">Ask where to run</option>
                <option value="customer">My runner</option>
                <option value="lixpi-hosted">Lixpi-hosted runner</option>
            </select>
        ` as HTMLSelectElement
        this.authMode = html`
            <select
                className="form-control"
                name="launch-authentication"
            >
                <option value="">Ask how to connect</option>
                <option value="customer-sign-in">My provider account</option>
                <option value="customer-api-key">My API key</option>
                <option value="lixpi-metered">Lixpi metered usage</option>
            </select>
        ` as HTMLSelectElement
        this.clarification = html`
            <select
                className="form-control"
                name="clarification-recipient"
            >
                <option value="">Use account default</option>
                <option value="assigner">Assigning agent</option>
                <option value="lead">Session lead</option>
            </select>
        ` as HTMLSelectElement
        this.recovery = html`
            <select
                className="form-control"
                name="lead-recovery"
            >
                <option value="">Ask what to do</option>
                <option value="pause">Pause the conversation</option>
                <option value="takeover">Appoint an eligible lead</option>
            </select>
        ` as HTMLSelectElement
        this.heartbeatSeconds = html`
            <input
                className="form-control"
                name="heartbeat-interval-seconds"
                type="number"
                min="0.001"
                step="any"
            />
        ` as HTMLInputElement
        this.heartbeatMisses = html`
            <input
                className="form-control"
                name="heartbeat-missed-threshold"
                type="number"
                min="1"
                step="1"
            />
        ` as HTMLInputElement
        this.grace = html`
            <input
                className="form-control"
                name="disconnect-grace-seconds"
                type="number"
                min="0"
                step="any"
            />
        ` as HTMLInputElement
        this.graceField = html`
            <label className="user-portal-preference-field">
                <span>Seconds to wait for a reconnect</span>
                ${this.grace}
            </label>
        ` as HTMLLabelElement
        this.harnessFilter = html`
            <select
                className="form-control"
                name="eligible-agent-types"
                multiple
                size="4"
                aria-describedby="eligible-agent-types-description"
            >
                ${harnesses.map(harness => html`<option value=${harness.id}>${harness.label}</option>`)}
            </select>
        ` as HTMLSelectElement
        this.tierFilter = html`
            <select
                className="form-control"
                name="eligible-model-tiers"
                multiple
                size="3"
                aria-describedby="eligible-model-tiers-description"
            ></select>
        ` as HTMLSelectElement
        this.takeoverFilters = html`
            <div>
                <label className="user-portal-preference-field">
                    <span>Eligible agent types</span>
                    <span id="eligible-agent-types-description">Leave empty to allow every agent type.</span>
                    ${this.harnessFilter}
                </label>
                <label className="user-portal-preference-field">
                    <span>Eligible model capability tiers</span>
                    <span id="eligible-model-tiers-description">Leave empty to allow every tier. A selected tier requires a verified match.</span>
                    ${this.tierFilter}
                </label>
            </div>
        ` as HTMLDivElement
        this.status = html`
            <p
                className="user-portal-preference-status"
                role="status"
            ></p>
        ` as HTMLParagraphElement
        this.enrollmentStatus = html`<p className="user-portal-section-description"></p>` as HTMLParagraphElement
        this.save = createGentelellaButton({
            document,
            label: 'Save launch and recovery',
            type: 'submit',
            variant: 'primary',
        })
        this.discard = createGentelellaButton({
            document,
            label: 'Discard changes',
            type: 'button',
            onClick: this.discardChanges,
        })
        this.form = html`
            <form
                className="user-portal-preference-form"
                oninput=${this.edited}
                onchange=${this.edited}
                onsubmit=${this.savePreferences}
            >
                <h2>Agent launch and recovery</h2>
                <label className="user-portal-preference-field">
                    <span>Apply to</span>
                    ${this.scope}
                </label>
                ${this.enrollmentStatus}
                <label className="user-portal-preference-field">
                    <span>Default run location</span>
                    ${this.placement}
                </label>
                <label className="user-portal-preference-field">
                    <span>Default provider authentication</span>
                    ${this.authMode}
                </label>
                <label className="user-portal-preference-field">
                    <span>Who answers helper questions</span>
                    ${this.clarification}
                </label>
                <label className="user-portal-preference-field">
                    <span>If the lead stays disconnected</span>
                    ${this.recovery}
                </label>
                <label className="user-portal-preference-field">
                    <span>Seconds between workload heartbeats</span>
                    ${this.heartbeatSeconds}
                </label>
                <label className="user-portal-preference-field">
                    <span>Consecutive missed heartbeats before stopping a workload</span>
                    ${this.heartbeatMisses}
                </label>
                ${this.graceField}
                ${this.takeoverFilters}
                <div className="user-portal-preference-actions">
                    ${this.save.el}
                    ${this.discard.el}
                </div>
                ${this.status}
            </form>
        ` as HTMLFormElement

        this.grantProfile = html`
            <select
                className="form-control"
                name="helper-profile"
                required
            ></select>
        ` as HTMLSelectElement
        this.grantPurpose = html`
            <select
                className="form-control"
                name="helper-purpose"
            >
                <option value="delegate">Start a helper during delegated work</option>
                <option value="takeover">Start a replacement lead after disconnect</option>
            </select>
        ` as HTMLSelectElement
        this.grantLimit = html`
            <input
                className="form-control"
                name="helper-launch-limit"
                type="number"
                min="1"
                step="1"
                required
            />
        ` as HTMLInputElement
        this.grant = createGentelellaButton({
            document,
            label: 'Save launch permission',
            type: 'submit',
            variant: 'primary',
        })
        this.grantForm = html`
            <form
                className="user-portal-preference-form"
                onsubmit=${this.saveGrant}
            >
                <h2>Launch permission for this session</h2>
                <p className="user-portal-section-description">Allow launches for ${this.linkedParticipantLabel ?? 'this agent'} while this session is active.</p>
                <label className="user-portal-preference-field">
                    <span>Runner profile</span>
                    ${this.grantProfile}
                </label>
                <label className="user-portal-preference-field">
                    <span>Allow this profile to</span>
                    ${this.grantPurpose}
                </label>
                <label className="user-portal-preference-field">
                    <span>Maximum launches</span>
                    ${this.grantLimit}
                </label>
                ${this.grant.el}
            </form>
        ` as HTMLFormElement
        this.grantList = html`<ul></ul>` as HTMLUListElement
        this.savedGrants = html`
            <section className="user-portal-preference-form">
                <h2>Saved helper launch permissions</h2>
                ${this.grantList}
            </section>
        ` as HTMLElement
        this.helperProfiles = html`
            <select
                className="form-control"
                name="helper-authorized-profiles"
                multiple
                size="4"
                aria-describedby="helper-authorized-profiles-description"
            ></select>
        ` as HTMLSelectElement
        this.helperLaunchLimit = html`
            <input
                className="form-control"
                name="helper-team-launch-limit"
                type="number"
                min="1"
                step="1"
                placeholder="Unlimited"
                aria-describedby="helper-team-launch-limit-description"
            />
        ` as HTMLInputElement
        this.helperDepthLimit = html`
            <input
                className="form-control"
                name="helper-depth-limit"
                type="number"
                min="1"
                step="1"
                placeholder="Unlimited"
                aria-describedby="helper-depth-limit-description"
            />
        ` as HTMLInputElement
        this.helperStatus = html`
            <p
                className="user-portal-preference-status"
                role="status"
            ></p>
        ` as HTMLParagraphElement
        this.helperSave = createGentelellaButton({
            document,
            label: 'Save helper launch settings',
            type: 'submit',
            variant: 'primary',
        })
        this.helperDiscard = createGentelellaButton({
            document,
            label: 'Discard changes',
            type: 'button',
            onClick: this.discardChanges,
        })
        this.helperForm = html`
            <form
                className="user-portal-preference-form"
                oninput=${this.helperEdited}
                onchange=${this.helperEdited}
                onsubmit=${this.saveHelperLaunch}
            >
                <h2>Helpers that agents start</h2>
                <p className="user-portal-section-description">Agents in your sessions can start helpers only on the runner profiles you select here. The lead and all of its helpers share one launch count in each session.</p>
                <label className="user-portal-preference-field">
                    <span>Runner profiles agents may use</span>
                    <span id="helper-authorized-profiles-description">An agent can ask for one of these profiles or let Lixpi choose among them. With none selected, agents can start helpers only where a session permission below allows it.</span>
                    ${this.helperProfiles}
                </label>
                <label className="user-portal-preference-field">
                    <span>Maximum helpers per session</span>
                    <span id="helper-team-launch-limit-description">Leave empty for no limit. Every helper an agent starts counts, whichever agent starts it.</span>
                    ${this.helperLaunchLimit}
                </label>
                <label className="user-portal-preference-field">
                    <span>Maximum helper levels</span>
                    <span id="helper-depth-limit-description">Leave empty for no limit. A helper the lead starts is level 1, and a helper it starts is level 2.</span>
                    ${this.helperDepthLimit}
                </label>
                <div className="user-portal-preference-actions">
                    ${this.helperSave.el}
                    ${this.helperDiscard.el}
                </div>
                ${this.helperStatus}
            </form>
        ` as HTMLFormElement
        this.el = html`
            <div className="user-portal-preferences">
                ${this.form}
                ${this.helperForm}
                ${this.grantForm}
                ${this.savedGrants}
            </div>
        ` as HTMLDivElement
        this.renderOptions()

        if (this.linkedParticipant)
            this.scope.value = scopeKey(this.linkedParticipant)

        this.resetDraft()
        this.unsubscribe = store.subscribe(state => {
            const ready = state.meta.loadingStatus === LoadingStatus.success && Boolean(state.data.userId)
            this.el.hidden = !ready
            this.saved = state.data.preferences?.orchestration ?? emptyPreferences

            if (
                !ready
                || this.destroyed
            )
                return

            if (this.optionsUserId !== state.data.userId) {
                this.optionsUserId = state.data.userId
                this.options = emptyOptions
                this.dirty = false
                this.stale = false
                this.status.textContent = ''
                this.renderOptions()
                void this.loadOptions(this.optionsUserId)
            }

            if (
                !this.busy
                && (this.dirty || this.helperDirty)
                && this.editedRevision !== this.saved.revision
            )
                this.markStale()

            if (
                !this.busy
                && !this.dirty
                && !this.helperDirty
            )
                this.resetDraft()

            this.renderGrants()
            this.reflectControls()
        })
    }

    private async loadOptions(userId: string): Promise<void> {
        let options = emptyOptions

        try {
            options = await this.user.getAgentOrchestrationOptions()
        } catch {
            // Profile and optional tier lookups can be retried by reopening preferences.
        }

        if (
            this.destroyed
            || this.optionsUserId !== userId
        )
            return

        this.options = options
        this.renderOptions()
        this.reflectControls()
    }

    private renderOptions(): void {
        const html = this.html
        const chosen = this.scope.value
        const allScopes = [
            ...(this.linkedParticipant ? [this.linkedParticipant] : []),
            ...this.options.profiles.map(
                profile => ({
                    kind: 'profile' as const,
                    runnerId: profile.runnerId,
                    profileId: profile.profileId,
                }),
            ),
            ...this.saved.overrides.map(override => override.scope),
        ]
        this.scopes = [...new Map(
            allScopes.map(scope => [scopeKey(scope), scope]),
        ).values()]
        this.scope.replaceChildren(
            html`<option value="">Account defaults</option>` as HTMLOptionElement,
            ...this.scopes.flatMap(scope => html`<option value=${scopeKey(scope)}>${this.scopeLabel(scope)}</option>`),
        )
        this.scope.value = this.scopes.some(scope => scopeKey(scope) === chosen) ? chosen : ''

        const currentProfile = this.grantProfile.value
        this.grantProfile.replaceChildren(
            html`<option value="">Select a profile</option>` as HTMLOptionElement,
            ...this.options.profiles.flatMap(profile => html`<option value=${profileKey(profile)}>${profileLabel(profile)}</option>`),
        )
        this.grantProfile.value = this.options.profiles.some(profile => profileKey(profile) === currentProfile) ? currentProfile : ''
        const selectedTiers = Array.from(this.tierFilter.selectedOptions, option => option.value)
        this.renderTiers(selectedTiers)
        this.renderHelperProfiles(
            Array.from(this.helperProfiles.selectedOptions, option => option.value),
        )

        this.enrollmentStatus.textContent = this.options.enrollmentAvailable
            ? this.options.profiles.length
                ? ''
                : 'No runner profiles are enrolled for this account.'
            : 'Runner profiles are unavailable for this account.'
        this.enrollmentStatus.hidden = !this.enrollmentStatus.textContent
    }

    private scopeLabel(scope: Scope): string {
        if (scope.kind === 'profile') {
            const profile = this.options.profiles.find(candidate => profileKey(candidate) === profileKey(scope))

            return profile ? profileLabel(profile) : `${scope.profileId} (unavailable profile)`
        }

        if (
            this.linkedParticipant
            && scopeKey(scope) === scopeKey(this.linkedParticipant)
        )
            return this.linkedParticipantLabel ?? scope.participantId

        return `${scope.participantId} from conversation ${scope.conversationAssetId}`
    }

    private renderTiers(selected: string[]): void {
        const missing = selected.filter(id => !this.options.tiers.some(tier => tier.id === id))
        const labels = [
            ...this.options.tiers,
            ...missing.map(
                id => ({
                    id,
                    label: `${id} (unavailable tier)`,
                }),
            ),
        ]
        this.tierFilter.replaceChildren(...labels.flatMap(tier => this.html`<option value=${tier.id}>${tier.label}</option>`))

        for (const option of this.tierFilter.options)
            option.selected = selected.includes(option.value)
    }

    // Saved profiles that the account no longer enrolls stay listed so the
    // person can see and remove them.
    private renderHelperProfiles(selected: string[]): void {
        const profiles = [
            ...this.options.profiles.map(
                profile => ({
                    key: profileKey(profile),
                    profile: {
                        runnerId: profile.runnerId,
                        profileId: profile.profileId,
                    },
                    label: profileLabel(profile),
                }),
            ),
            ...(this.saved.helperLaunch?.authorizedProfiles ?? []).map(
                profile => ({
                    key: profileKey(profile),
                    profile,
                    label: `${profile.profileId} (unavailable profile)`,
                }),
            ),
        ]
        this.helperChoices = new Map()
        const entries = profiles.filter(entry => {
            if (this.helperChoices.has(entry.key))
                return false

            this.helperChoices.set(entry.key, entry.profile)

            return true
        })
        this.helperProfiles.replaceChildren(...entries.flatMap(entry => this.html`<option value=${entry.key}>${entry.label}</option>`))

        for (const option of this.helperProfiles.options)
            option.selected = selected.includes(option.value)
    }

    private readHelperDraft(): AgentHelperLaunchPolicy {
        const authorizedProfiles = Array.from(this.helperProfiles.selectedOptions, option => this.helperChoices.get(option.value)).filter(
            profile => profile !== undefined,
        )
        const maxLaunches = this.helperLaunchLimit.valueAsNumber
        const maxDepth = this.helperDepthLimit.valueAsNumber

        return {
            authorizedProfiles,
            ...(Number.isSafeInteger(maxLaunches) ? { maxLaunches } : {}),
            ...(Number.isSafeInteger(maxDepth) ? { maxDepth } : {}),
        }
    }

    private resetHelperDraft(): void {
        const policy = this.saved.helperLaunch
        this.renderHelperProfiles(
            (policy?.authorizedProfiles ?? []).map(profileKey),
        )
        this.helperLaunchLimit.value = policy?.maxLaunches === undefined ? '' : String(policy.maxLaunches)
        this.helperDepthLimit.value = policy?.maxDepth === undefined ? '' : String(policy.maxDepth)
        this.helperBaseline = JSON.stringify(
            this.readHelperDraft(),
        )
        this.helperDirty = false
        this.helperStatus.textContent = ''
    }

    private readonly helperEdited = (): void => {
        if (this.stale)
            return

        this.helperDirty = this.helperBaseline !== JSON.stringify(
            this.readHelperDraft(),
        )
        this.helperStatus.textContent = ''
        this.reflectControls()
    }

    private readonly saveHelperLaunch = (event: SubmitEvent): void => {
        event.preventDefault()

        if (
            !this.helperDirty
            || this.dirty
            || !this.helperForm.reportValidity()
        )
            return

        void this.persist(
            {
                ...this.savedContent(),
                helperLaunch: this.readHelperDraft(),
            },
            this.helperStatus,
        )
    }

    private savedContent(): AccountAgentOrchestrationContent {
        return {
            defaults: this.saved.defaults,
            overrides: this.saved.overrides,
            launchGrants: this.saved.launchGrants,
            ...(this.saved.helperLaunch ? { helperLaunch: this.saved.helperLaunch } : {}),
        }
    }

    private currentDefaults(): AgentOrchestrationDefaults {
        if (!this.scope.value)
            return this.saved.defaults

        return this.saved.overrides.find(override => scopeKey(override.scope) === this.scope.value)?.preferences ?? {}
    }

    private readDraft(): AgentOrchestrationDefaults {
        const placement = this.placement.value as NonNullable<AgentOrchestrationDefaults['placement']> | ''
        const authMode = this.authMode.value as NonNullable<AgentOrchestrationDefaults['authMode']> | ''
        const clarification = this.clarification.value as NonNullable<AgentOrchestrationDefaults['clarificationRecipient']> | ''
        const attemptHeartbeat = this.heartbeatSeconds.value
            || this.heartbeatMisses.value
            ? {
                intervalMs: Math.round(this.heartbeatSeconds.valueAsNumber * 1000),
                missedThreshold: this.heartbeatMisses.valueAsNumber,
            }
            : undefined
        const draft: AgentOrchestrationDefaults = {
            ...(placement ? { placement } : {}),
            ...(authMode ? { authMode } : {}),
            ...(clarification
                && (clarification !== 'assigner' || this.scope.value)
                ? { clarificationRecipient: clarification }
                : {}),
            ...(attemptHeartbeat ? { attemptHeartbeat } : {}),
        }

        if (!this.recovery.value)
            return draft

        const graceMs = Math.round(this.grace.valueAsNumber * 1000)

        if (this.recovery.value === 'pause')
            return {
                ...draft,
                recovery: {
                    graceMs,
                    onLeadLoss: 'pause',
                },
            }

        const eligibleHarnesses = Array.from(this.harnessFilter.selectedOptions, option => option.value as ConversationParticipantHarness)
        const eligibleTierIds = Array.from(this.tierFilter.selectedOptions, option => option.value)

        return {
            ...draft,
            recovery: {
                graceMs,
                onLeadLoss: 'takeover',
                ...(eligibleHarnesses.length ? { eligibleHarnesses } : {}),
                ...(eligibleTierIds.length ? { eligibleTierIds } : {}),
            },
        }
    }

    private resetDraft(): void {
        this.renderOptions()
        const defaults = this.currentDefaults()
        const recovery = defaults.recovery
        const scope = this.scopes.find(candidate => scopeKey(candidate) === this.scope.value)
        const inherited = scope?.kind === 'participant' ? 'Use profile or account default' : 'Use account default'
        this.placement.options[0]!.text = scope ? inherited : 'Ask where to run'
        this.authMode.options[0]!.text = scope ? inherited : 'Ask how to connect'
        this.recovery.options[0]!.text = scope ? inherited : 'Ask what to do'
        this.clarification.options[0]!.hidden = !scope
        this.clarification.options[0]!.text = inherited
        this.placement.value = defaults.placement ?? ''
        this.authMode.value = defaults.authMode ?? ''
        this.clarification.value = defaults.clarificationRecipient ?? (scope ? '' : 'assigner')
        this.recovery.value = recovery?.onLeadLoss ?? ''
        this.heartbeatSeconds.placeholder = scope ? inherited : '10'
        this.heartbeatMisses.placeholder = scope ? inherited : '3'
        this.heartbeatSeconds.value = defaults.attemptHeartbeat ? String(defaults.attemptHeartbeat.intervalMs / 1000) : ''
        this.heartbeatMisses.value = defaults.attemptHeartbeat ? String(defaults.attemptHeartbeat.missedThreshold) : ''
        this.grace.value = recovery ? String(recovery.graceMs / 1000) : ''

        for (const option of this.harnessFilter.options)
            option.selected = recovery?.onLeadLoss === 'takeover' && Boolean(
                recovery.eligibleHarnesses?.includes(option.value as ConversationParticipantHarness),
            )

        this.renderTiers(recovery?.onLeadLoss === 'takeover' ? (recovery.eligibleTierIds ?? []) : [])
        this.resetHelperDraft()
        this.editedRevision = this.saved.revision
        this.baseline = JSON.stringify(
            this.readDraft(),
        )
        this.dirty = false
        this.stale = false
        this.reflectControls()
    }

    private readonly selectScope = (): void => {
        this.status.textContent = ''
        this.resetDraft()
    }

    private readonly edited = (event: Event): void => {
        if (
            event.target === this.scope
            || this.stale
        )
            return

        this.dirty = this.baseline !== JSON.stringify(
            this.readDraft(),
        )
        this.status.textContent = ''
        this.reflectControls()
    }

    private readonly savePreferences = (event: SubmitEvent): void => {
        event.preventDefault()

        if (
            !this.dirty
            || this.helperDirty
            || !this.form.reportValidity()
        )
            return

        const draft = this.readDraft()
        const scope = this.scopes.find(candidate => scopeKey(candidate) === this.scope.value)
        let overrides = this.saved.overrides

        if (scope) {
            overrides = overrides.filter(entry => scopeKey(entry.scope) !== scopeKey(scope))

            if (Object.keys(draft).length)
                overrides = [...overrides, {
                    scope,
                    preferences: draft,
                }]
        }

        void this.persist({
            ...this.savedContent(),
            defaults: scope ? this.saved.defaults : draft,
            overrides,
        })
    }

    private readonly saveGrant = (event: SubmitEvent): void => {
        event.preventDefault()
        const scope = this.linkedParticipant
        const profile = this.options.profiles.find(candidate => profileKey(candidate) === this.grantProfile.value)

        if (
            !scope
            || !profile
            || this.dirty
            || this.helperDirty
            || !this.grantForm.reportValidity()
        )
            return

        const parentParticipantId = scope.participantId
        const purpose = this.grantPurpose.value as AgentHelperLaunchGrant['purpose']
        const previous = this.saved.launchGrants.find(
            grant =>
                sameAgentOrchestrationSession(grant, scope)
                && grant.parentParticipantId === parentParticipantId
                && grant.purpose === purpose
                && profileKey(grant) === profileKey(profile),
        )
        const grant: AgentHelperLaunchGrant = {
            organizationId: scope.organizationId,
            workspaceId: scope.workspaceId,
            conversationAssetId: scope.conversationAssetId,
            sessionGeneration: scope.sessionGeneration,
            parentParticipantId,
            grantId: previous?.grantId ?? globalThis.crypto.randomUUID(),
            purpose,
            runnerId: profile.runnerId,
            profileId: profile.profileId,
            maxLaunches: this.grantLimit.valueAsNumber,
        }
        void this.persist({
            ...this.savedContent(),
            launchGrants: [...this.saved.launchGrants.filter(entry => entry.grantId !== grant.grantId), grant],
        })
    }

    private renderGrants(): void {
        const html = this.html
        this.savedGrants.hidden = !this.saved.launchGrants.length
        this.grantList.replaceChildren(
            ...this.saved.launchGrants.flatMap(grant => {
                const revoke = (): void => {
                    if (
                        this.dirty
                        || this.helperDirty
                    )
                        return

                    void this.persist({
                        ...this.savedContent(),
                        launchGrants: this.saved.launchGrants.filter(candidate => candidate.grantId !== grant.grantId),
                    })
                }
                const purpose = grant.purpose === 'takeover' ? 'replacement lead' : 'delegated helper'

                return html`
                    <li>
                        <span>${grant.profileId} for ${grant.parentParticipantId}, ${purpose}, up to ${grant.maxLaunches} launches</span>
                        <button
                            type="button"
                            className="btn btn-default"
                            onclick=${revoke}
                        >Revoke</button>
                    </li>
                `
            }),
        )
        this.reflectControls()
    }

    private markStale(): void {
        this.stale = true
        const message = 'Preferences changed in another tab or device. Reload the saved settings before trying again.'
        this.status.textContent = this.helperDirty ? '' : message
        this.helperStatus.textContent = this.helperDirty ? message : ''
    }

    private readonly discardChanges = (): void => {
        if (this.stale)
            void this.reload()
        else {
            this.status.textContent = ''
            this.resetDraft()
        }
    }

    private async reload(): Promise<void> {
        this.busy = true
        this.reflectControls()

        try {
            await this.user.refreshUser()

            if (!this.destroyed) {
                this.status.textContent = ''
                this.resetDraft()
            }
        } catch {
            this.status.textContent = 'Could not reload the saved preferences. Try again.'
        } finally {
            this.busy = false
            this.reflectControls()
        }
    }

    private async persist(
        content: AccountAgentOrchestrationContent,
        status = this.status,
    ): Promise<void> {
        if (
            this.busy
            || this.stale
        )
            return

        this.busy = true
        status.textContent = ''
        this.reflectControls()

        try {
            await this.user.updatePreferences({ orchestration: {
                ...content,
                baseRevision: this.editedRevision,
            } })

            if (!this.destroyed) {
                this.resetDraft()
                status.textContent = 'Saved'
            }
        } catch (error) {
            const code = error instanceof Error ? error.message : ''

            if (code === 'ACCOUNT_ORCHESTRATION_PREFERENCES_STALE')
                this.markStale()
            else
                status.textContent = saveMessages[code] ?? 'Could not save. Try again.'
        } finally {
            this.busy = false
            this.reflectControls()
        }
    }

    // Each form saves the whole orchestration record, so only one may hold
    // unsaved edits at a time.
    private reflectControls(): void {
        const readOnly = this.busy || this.stale
        const mainLocked = readOnly || this.helperDirty
        const otherLocked = readOnly
            || this.dirty
            || this.helperDirty
        this.scope.disabled = mainLocked || this.dirty
        this.placement.disabled = mainLocked
        this.authMode.disabled = mainLocked
        this.recovery.disabled = mainLocked
        this.clarification.disabled = mainLocked
        this.heartbeatSeconds.disabled = mainLocked
        this.heartbeatMisses.disabled = mainLocked
        this.heartbeatSeconds.required = Boolean(this.heartbeatMisses.value)
        this.heartbeatMisses.required = Boolean(this.heartbeatSeconds.value)
        this.grace.disabled = mainLocked || !this.recovery.value
        this.grace.required = Boolean(this.recovery.value)
        this.graceField.hidden = !this.recovery.value
        this.takeoverFilters.hidden = this.recovery.value !== 'takeover'
        this.harnessFilter.disabled = mainLocked
        this.tierFilter.disabled = mainLocked || !this.tierFilter.options.length
        this.helperForm.hidden = !this.options.profiles.length && !this.saved.helperLaunch?.authorizedProfiles.length
        this.helperProfiles.disabled = readOnly
            || this.dirty
            || !this.helperProfiles.options.length
        this.helperLaunchLimit.disabled = readOnly || this.dirty
        this.helperDepthLimit.disabled = readOnly || this.dirty
        this.helperSave.setDisabled(readOnly || this.dirty || !this.helperDirty)
        this.helperDiscard.el.hidden = !this.helperDirty
        this.helperDiscard.setDisabled(this.busy)
        this.helperDiscard.setLabel(this.stale ? 'Reload preferences' : 'Discard changes')
        this.grantForm.hidden = !this.linkedParticipant || !this.options.profiles.length
        this.grantProfile.disabled = otherLocked
        this.grantPurpose.disabled = otherLocked
        this.grantLimit.disabled = otherLocked
        this.grant.setDisabled(otherLocked)
        this.save.setDisabled(mainLocked || !this.dirty)
        this.discard.el.hidden = !this.dirty && !(this.stale && !this.helperDirty)
        this.discard.setDisabled(this.busy)
        this.discard.setLabel(this.stale ? 'Reload preferences' : 'Discard changes')

        for (const button of this.grantList.querySelectorAll('button'))
            button.disabled = otherLocked
    }

    destroy(): void {
        this.destroyed = true
        this.unsubscribe()
        this.save.destroy()
        this.discard.destroy()
        this.grant.destroy()
        this.helperSave.destroy()
        this.helperDiscard.destroy()
        this.el.remove()
    }
}
