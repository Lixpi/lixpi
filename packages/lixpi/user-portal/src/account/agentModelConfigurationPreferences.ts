import {
    defaultAgentModelConfigurations,
    LoadingStatus,
    type AccountModelProfile,
    type AccountModelProfileDefault,
    type AccountModelProfileDraft,
    type AgentCustomHarnessModelMapping,
    type AgentModelClass,
    type AgentModelClassMapping,
    type AgentModelConfigurationProfile,
    type AgentModelRoutingPriority,
    type AgentOrchestrationAuthMode,
    type AgentOrchestrationOptions,
    type ConversationParticipantHarness,
} from '@lixpi/constants'
import {
    type UserStateStore,
    type WebClientUserService,
} from '@lixpi/auth-client'
import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import {
    createGentelellaButton,
    type GentelellaButtonInstance,
} from '@lixpi/ui-kit-gentelella/components/button'

type RunnerProfile = AgentOrchestrationOptions['profiles'][number]
type NativeHarness = Exclude<ConversationParticipantHarness, 'custom'>
type Choice<Value extends string> = {
    value: Value
    label: string
}

const nativeHarnesses: ReadonlyArray<Choice<NativeHarness>> = [
    {
        value: 'lixpi',
        label: 'Lixpi',
    },
    {
        value: 'claude-code',
        label: 'Claude Code',
    },
    {
        value: 'codex',
        label: 'Codex',
    },
]
const priorityHarnesses: ReadonlyArray<Choice<ConversationParticipantHarness>> = [
    ...nativeHarnesses,
    {
        value: 'custom',
        label: 'Custom agents',
    },
]
const authModes: ReadonlyArray<Choice<AgentOrchestrationAuthMode>> = [
    {
        value: 'customer-sign-in',
        label: 'My provider account',
    },
    {
        value: 'customer-api-key',
        label: 'My API key',
    },
    {
        value: 'lixpi-metered',
        label: 'Lixpi metered usage',
    },
]
const priorityKinds: ReadonlyArray<Choice<AgentModelRoutingPriority['kind']>> = [
    {
        value: 'model',
        label: 'Model',
    },
    {
        value: 'harness',
        label: 'Harness',
    },
    {
        value: 'provider',
        label: 'Provider',
    },
]
const providerPattern = '[A-Za-z0-9][A-Za-z0-9._\\-]{0,63}'
const failureMessages: Record<string, string> = {
    ACCOUNT_MODEL_PROFILE_INVALID: 'This profile could not be saved. Check that every class has a name and a range, and that every mapping names a model.',
    ACCOUNT_MODEL_PROFILE_COMPLEXITY_INVALID: 'Enter an ordered complexity range using numbers between −9,007,199,254,740,991 and 9,007,199,254,740,991. Nonzero values must have a magnitude of at least 1e−130.',
    ACCOUNT_MODEL_PROFILE_NAME_TAKEN: 'Another profile already uses this name. Choose a different name.',
    ACCOUNT_MODEL_PROFILE_CURSOR_INVALID: 'The profile list changed. Reload the saved profiles to continue.',
    ACCOUNT_RUNNER_ENROLLMENT_UNAVAILABLE: 'Runner enrollment is unavailable for this account, so custom runner mappings cannot change right now.',
    ACCOUNT_RUNNER_PROFILE_UNAVAILABLE: 'A custom runner in this profile is no longer enrolled for this account.',
}
const staleProfileMessage = 'This profile was changed in another window. Reload the saved profiles to see that version before you edit it again.'
const genericFailure = 'Could not reach your model profiles. Try again.'

const runnerKey = (row: {
    runnerId: string
    profileId: string
}): string => JSON.stringify([row.runnerId, row.profileId])

const newerDefault = (
    current: AccountModelProfileDefault | undefined,
    next: AccountModelProfileDefault,
): AccountModelProfileDefault => !current
    || next.revision >= current.revision
    ? next
    : current

const draftOf = (profile: AgentModelConfigurationProfile): AccountModelProfileDraft => {
    const {
        id: _id,
        ...draft
    } = structuredClone(profile)

    return draft
}

const priorityLabel = (entry: AgentModelRoutingPriority): string => {
    if (entry.kind === 'model')
        return `model ${entry.modelId}`

    if (entry.kind === 'provider')
        return `provider ${entry.provider}`

    return `harness ${entry.harness}${entry.authMode ? ` with ${entry.authMode}` : ''}`
}

// The Settings editor for account model profiles. Profiles are separate
// records loaded a page at a time. The editor holds one draft, saves it
// against the revision it was loaded at, and moves the account default
// through its own revisioned pointer.
export class AgentModelConfigurationPreferences {
    readonly el: HTMLFormElement

    private readonly html: ReturnType<typeof createDocumentHtml>
    private readonly profileSelect: HTMLSelectElement
    private readonly editor: HTMLFieldSetElement
    private readonly defaultNote: HTMLParagraphElement
    private readonly status: HTMLParagraphElement
    private readonly loadMore: GentelellaButtonInstance
    private readonly createProfile: GentelellaButtonInstance
    private readonly duplicateProfile: GentelellaButtonInstance
    private readonly makeDefault: GentelellaButtonInstance
    private readonly removeProfile: GentelellaButtonInstance
    private readonly confirmRemove: GentelellaButtonInstance
    private readonly cancelRemove: GentelellaButtonInstance
    private readonly saveProfile: GentelellaButtonInstance
    private readonly discardChanges: GentelellaButtonInstance
    private readonly reloadProfiles: GentelellaButtonInstance
    private readonly unsubscribe: () => void
    private profiles: AccountModelProfile[] = []
    private pointer?: AccountModelProfileDefault
    private cursor?: string
    private catalogRevision?: number
    private selectedId?: string
    private draft?: AccountModelProfileDraft
    private baseRevision = 0
    private runnerProfiles: RunnerProfile[] = []
    private userId?: string
    private loaded = false
    private dirty = false
    private conflict = false
    private confirmingRemove = false
    private busy = false
    private destroyed = false

    constructor(
        document: Document,
        private readonly user: WebClientUserService,
        store: UserStateStore,
    ) {
        const html = createDocumentHtml(document)
        this.html = html
        const button = (
            label: string,
            onClick: () => void,
        ): GentelellaButtonInstance =>
            createGentelellaButton({
                document,
                label,
                type: 'button',
                onClick,
            })
        this.loadMore = button('Load more profiles', () => void this.run(async userId => await this.loadNextPage(userId)))
        this.createProfile = button(
            'New profile',
            () => this.startDraft(
                draftOf(defaultAgentModelConfigurations().profiles[0]),
            ),
        )
        this.duplicateProfile = button(
            'Duplicate',
            () => this.draft && this.startDraft(
                structuredClone(this.draft),
            ),
        )
        this.makeDefault = button('Make account default', () => void this.run(async userId => await this.setDefault(userId)))
        this.removeProfile = button('Delete profile', () => this.askToRemove())
        this.confirmRemove = createGentelellaButton({
            document,
            label: 'Delete permanently',
            type: 'button',
            variant: 'danger',
            onClick: () => void this.run(async userId => await this.remove(userId)),
        })
        this.cancelRemove = button('Keep profile', () => this.cancelRemoval())
        this.saveProfile = createGentelellaButton({
            document,
            label: 'Save profile',
            type: 'submit',
            variant: 'primary',
        })
        this.discardChanges = button('Discard changes', () => this.discard())
        this.reloadProfiles = button('Reload saved profiles', () => void this.run(async userId => await this.loadFirstPage(userId)))
        this.profileSelect = html`
            <select
                className="form-control"
                aria-describedby="user-portal-model-profile-default"
                onchange=${this.selectFromList}
            ></select>
        ` as HTMLSelectElement
        this.defaultNote = html`
            <p
                id="user-portal-model-profile-default"
                className="user-portal-section-description"
            ></p>
        ` as HTMLParagraphElement
        this.status = html`
            <p
                className="user-portal-preference-status"
                role="status"
            ></p>
        ` as HTMLParagraphElement
        this.editor = html`<fieldset className="user-portal-model-profile-editor"></fieldset>` as HTMLFieldSetElement
        this.el = html`
            <form
                className="user-portal-preference-form"
                onsubmit=${this.save}
                hidden
            >
                <h2>Model profiles</h2>
                <p className="user-portal-section-description">A model profile sorts models into classes by the task complexity each class handles, then orders the rules that choose between eligible models. Every session uses the account default unless its owner picks another profile for that session. Saved edits apply to sessions that use the profile, including sessions that are already running.</p>
                <label className="user-portal-preference-field">
                    <span>Profile</span>
                    ${this.profileSelect}
                </label>
                ${this.defaultNote}
                <div className="user-portal-preference-actions">
                    ${this.loadMore.el}
                    ${this.createProfile.el}
                    ${this.duplicateProfile.el}
                    ${this.makeDefault.el}
                    ${this.removeProfile.el}
                    ${this.confirmRemove.el}
                    ${this.cancelRemove.el}
                </div>
                ${this.editor}
                <div className="user-portal-preference-actions">
                    ${this.saveProfile.el}
                    ${this.discardChanges.el}
                    ${this.reloadProfiles.el}
                </div>
                ${this.status}
            </form>
        ` as HTMLFormElement
        this.unsubscribe = store.subscribe(state => {
            const ready = state.meta.loadingStatus === LoadingStatus.success && Boolean(state.data.userId)
            this.el.hidden = !ready
            const userId = ready ? state.data.userId : undefined

            if (userId === this.userId)
                return

            this.userId = userId
            this.clear()

            if (userId) {
                void this.run(async current => await this.loadFirstPage(current))
                void this.loadRunnerProfiles(userId)
            }
        })
    }

    private current(userId: string): boolean {
        return !this.destroyed && this.userId === userId
    }

    private clear(): void {
        this.profiles = []
        this.pointer = undefined
        this.cursor = undefined
        this.catalogRevision = undefined
        this.selectedId = undefined
        this.draft = undefined
        this.baseRevision = 0
        this.runnerProfiles = []
        this.loaded = false
        this.dirty = false
        this.conflict = false
        this.confirmingRemove = false
        this.busy = false
        this.status.textContent = ''
        this.render()
    }

    // One request at a time. A reply for an account that is no longer
    // signed in is ignored.
    private async run(task: (userId: string) => Promise<void>): Promise<void> {
        const userId = this.userId

        if (
            !userId
            || this.busy
        )
            return

        this.busy = true
        this.status.textContent = ''
        this.reflect()

        try {
            await task(userId)
        } catch (error) {
            if (this.current(userId))
                await this.fail(userId, error)
        } finally {
            if (this.current(userId)) {
                this.busy = false
                this.reflect()
            }
        }
    }

    private async loadRunnerProfiles(userId: string): Promise<void> {
        try {
            const options = await this.user.getAgentOrchestrationOptions()

            if (this.current(userId)) {
                this.runnerProfiles = options.profiles.filter(profile => profile.location === 'customer')
                this.renderEditor()
            }
        } catch {
            // Saved runner mappings stay editable when enrollment discovery is unavailable.
        }
    }

    private remember(record: AccountModelProfile): void {
        const index = this.profiles.findIndex(entry => entry.profile.id === record.profile.id)

        if (index < 0)
            this.profiles = [...this.profiles, record]
        else
            this.profiles = this.profiles.with(index, record)
    }

    private forget(profileId: string): void {
        this.profiles = this.profiles.filter(entry => entry.profile.id !== profileId)
    }

    private async loadFirstPage(userId: string): Promise<void> {
        const page = await this.user.listModelProfiles()

        if (!this.current(userId))
            return

        const keep = this.selectedId
        this.profiles = page.profiles
        this.cursor = page.cursor
        this.catalogRevision = page.catalogRevision
        this.pointer = page.default
        await this.include(userId, page.default.profileId)

        if (keep)
            await this.include(userId, keep)

        if (!this.current(userId))
            return

        this.loaded = true
        this.select(keep
            && this.profiles.some(entry => entry.profile.id === keep)
            ? keep
            : page.default.profileId)
    }

    private async loadNextPage(userId: string): Promise<void> {
        if (!this.cursor)
            return

        const page = await this.user.listModelProfiles({ cursor: this.cursor })

        if (!this.current(userId))
            return

        if (page.catalogRevision !== this.catalogRevision) {
            await this.loadFirstPage(userId)

            return
        }

        for (const record of page.profiles)
            this.remember(record)

        this.cursor = page.cursor
        this.pointer = newerDefault(this.pointer, page.default)
        this.renderProfileOptions()
    }

    // The default or the selected profile may sit on a later page. It is read
    // directly so the editor can always show it.
    private async include(
        userId: string,
        profileId: string,
    ): Promise<void> {
        if (this.profiles.some(entry => entry.profile.id === profileId))
            return

        try {
            const result = await this.user.getModelProfile(profileId)

            if (!this.current(userId))
                return

            this.remember(result.profile)
            this.pointer = newerDefault(this.pointer, result.default)
        } catch (error) {
            if (!(error instanceof Error && error.message === 'ACCOUNT_MODEL_PROFILE_NOT_FOUND'))
                throw error
        }
    }

    private select(profileId: string): void {
        const record = this.profiles.find(entry => entry.profile.id === profileId)

        if (!record)
            return

        this.selectedId = profileId
        this.draft = draftOf(record.profile)
        this.baseRevision = record.revision
        this.dirty = false
        this.conflict = false
        this.confirmingRemove = false
        this.render()
    }

    private readonly selectFromList = (event: Event): void => {
        const value = (event.currentTarget as HTMLSelectElement).value

        if (value)
            this.select(value)
    }

    private startDraft(source: AccountModelProfileDraft): void {
        this.selectedId = undefined
        this.draft = {
            ...source,
            name: '',
        }
        this.baseRevision = 0
        this.dirty = true
        this.conflict = false
        this.confirmingRemove = false
        this.status.textContent = 'Name the new profile, then save it.'
        this.render()
    }

    private discard(): void {
        if (this.selectedId)
            this.select(this.selectedId)
        else if (this.pointer)
            this.select(this.pointer.profileId)

        this.status.textContent = ''
    }

    private askToRemove(): void {
        this.confirmingRemove = true
        this.status.textContent = `Deleting "${this.draft?.name ?? ''}" cannot be undone. Sessions that use it switch to the account default.`
        this.reflect()
    }

    private cancelRemoval(): void {
        this.confirmingRemove = false
        this.status.textContent = ''
        this.reflect()
    }

    private async setDefault(userId: string): Promise<void> {
        const profileId = this.selectedId

        if (
            !profileId
            || !this.pointer
        )
            return

        const result = await this.user.setDefaultModelProfile(profileId, this.pointer.revision)

        if (!this.current(userId))
            return

        this.pointer = newerDefault(this.pointer, result.default)
        this.status.textContent = 'This profile is now the account default.'
        this.render()
    }

    private async remove(userId: string): Promise<void> {
        const profileId = this.selectedId

        if (!profileId)
            return

        const result = await this.user.deleteModelProfile(profileId, this.baseRevision)

        if (!this.current(userId))
            return

        this.forget(profileId)
        this.pointer = newerDefault(this.pointer, result.default)
        await this.include(userId, result.default.profileId)

        if (!this.current(userId))
            return

        this.select(result.default.profileId)
        this.status.textContent = 'The profile was deleted.'
    }

    private readonly save = (event: SubmitEvent): void => {
        event.preventDefault()

        if (
            !this.draft
            || !this.dirty
            || this.conflict
            || this.busy
        )
            return

        const problem = this.problem(this.draft)

        if (problem) {
            this.status.textContent = problem

            return
        }

        if (!this.el.reportValidity())
            return

        void this.run(async userId => await this.persist(userId))
    }

    private async persist(userId: string): Promise<void> {
        const draft = this.content()

        if (!draft)
            return

        const result = this.selectedId
            ? await this.user.updateModelProfile(
                {
                    ...draft,
                    id: this.selectedId,
                },
                this.baseRevision,
            )
            : await this.user.createModelProfile(draft)

        if (!this.current(userId))
            return

        this.pointer = newerDefault(this.pointer, result.default)
        this.remember(result.profile)
        this.select(result.profile.profile.id)
        this.status.textContent = 'Saved. Sessions that use this profile follow the saved version from their next routing decision.'
    }

    private async fail(
        userId: string,
        error: unknown,
    ): Promise<void> {
        const code = error instanceof Error ? error.message : ''

        if (code === 'ACCOUNT_MODEL_PROFILE_STALE') {
            this.conflict = true
            this.status.textContent = staleProfileMessage

            return
        }

        if (
            code === 'ACCOUNT_MODEL_PROFILE_NOT_FOUND'
            || code === 'ACCOUNT_MODEL_PROFILE_DEFAULT_STALE'
            || code === 'ACCOUNT_MODEL_PROFILE_IS_DEFAULT'
        ) {
            if (
                code === 'ACCOUNT_MODEL_PROFILE_NOT_FOUND'
                && this.selectedId
            )
                this.forget(this.selectedId)

            try {
                await this.loadFirstPage(userId)
            } catch {
                if (this.current(userId))
                    this.status.textContent = genericFailure

                return
            }

            if (this.current(userId))
                this.status.textContent = code === 'ACCOUNT_MODEL_PROFILE_NOT_FOUND'
                    ? 'That profile was deleted in another window. The saved profiles have been reloaded.'
                    : 'The account default changed in another window. The saved profiles have been reloaded.'

            return
        }

        this.status.textContent = failureMessages[code] ?? (this.loaded ? genericFailure : 'Model profiles could not be loaded. Select Reload saved profiles to try again.')
    }

    // The server applies the same rules. Checking here explains the problem
    // in terms of the row that causes it.
    private problem(draft: AccountModelProfileDraft): string | undefined {
        const inverted = draft.classes.find(row => row.minComplexity > row.maxComplexity)

        if (inverted)
            return `In the class "${inverted.label}", the minimum complexity is above the maximum.`

        const mappings = new Set<string>()

        for (const row of draft.models) {
            const key = JSON.stringify([row.harness ?? null, row.modelId])

            if (mappings.has(key))
                return `The model "${row.modelId}" is mapped twice for the same harness.`

            mappings.add(key)
        }

        const orphan = draft.customHarnesses.find(
            row => !row.modelClassId && !draft.models.some(model => model.modelId === row.modelId && model.harness === undefined),
        )

        if (orphan)
            return `The custom runner ${orphan.profileId} inherits the class of "${orphan.modelId}", but no mapping for every harness covers that model. Choose a class or add that mapping.`

        const mapped = new Set([
            ...draft.models.map(row => row.modelId),
            ...draft.customHarnesses.map(row => row.modelId),
        ])
        const rules = new Set<string>()

        for (const entry of draft.priority ?? []) {
            if (
                entry.kind === 'model'
                && !mapped.has(entry.modelId)
            )
                return `A routing rule names the model "${entry.modelId}", which this profile does not map. Map that model or remove the rule.`

            const key = priorityLabel(entry)

            if (rules.has(key))
                return `The routing list has the rule for ${key} twice.`

            rules.add(key)
        }

        return undefined
    }

    // Empty optional fields are omitted so the saved profile carries only
    // what the owner chose.
    private content(): AccountModelProfileDraft | undefined {
        if (!this.draft)
            return undefined

        const {
            priority,
            ...draft
        } = structuredClone(this.draft)

        return {
            ...draft,
            models: draft.models.map(
                ({
                    provider,
                    ...row
                }) => ({
                    ...row,
                    ...(provider ? { provider } : {}),
                }),
            ),
            ...(priority?.length ? { priority } : {}),
        }
    }

    private edit(change: () => void): void {
        change()
        this.dirty = true

        if (
            !this.conflict
            && !this.busy
        )
            this.status.textContent = ''

        this.reflect()
    }

    private restructure(change: () => void): void {
        this.edit(change)
        this.renderEditor()
    }

    private render(): void {
        this.renderProfileOptions()
        this.renderEditor()
    }

    private renderProfileOptions(): void {
        const html = this.html
        const options = this.profiles.map(
            entry => html`
                <option
                    value=${entry.profile.id}
                    selected=${entry.profile.id === this.selectedId}
                >${entry.profile.name}${entry.profile.id === this.pointer?.profileId ? ' (account default)' : ''}</option>
            `,
        )
        const draftOption = this.draft
            && !this.selectedId
            ? html`
                <option
                    value=""
                    selected
                >New profile (not saved)</option>
            `
            : null
        this.profileSelect.replaceChildren(...(draftOption ? [...options, draftOption] : options).flat())
        this.reflect()
    }

    private reflect(): void {
        const selected = Boolean(this.selectedId)
        const isDefault = selected && this.selectedId === this.pointer?.profileId
        const locked = this.busy || !this.loaded
        this.profileSelect.disabled = locked || this.dirty
        this.loadMore.el.hidden = !this.cursor
        this.loadMore.setDisabled(locked || this.dirty)
        this.createProfile.setDisabled(locked || this.dirty)
        this.duplicateProfile.setDisabled(locked || !this.draft)
        this.makeDefault.el.hidden = !selected || isDefault
        this.makeDefault.setDisabled(locked || this.dirty || this.conflict)
        this.removeProfile.el.hidden = !selected || this.confirmingRemove
        this.removeProfile.setDisabled(locked || this.dirty || isDefault)
        this.confirmRemove.el.hidden = !this.confirmingRemove
        this.confirmRemove.setDisabled(locked)
        this.cancelRemove.el.hidden = !this.confirmingRemove
        this.cancelRemove.setDisabled(locked)
        this.saveProfile.setDisabled(locked || !this.dirty || this.conflict)
        this.saveProfile.setBusy(this.busy)
        this.discardChanges.setDisabled(this.busy || !this.dirty)
        this.reloadProfiles.setDisabled(this.busy || !this.userId)
        this.editor.disabled = locked || this.conflict

        if (!this.draft)
            this.defaultNote.textContent = ''
        else if (isDefault)
            this.defaultNote.textContent = 'This is the account default. It cannot be deleted until another profile becomes the default.'
        else if (selected)
            this.defaultNote.textContent = 'Sessions use this profile only when their owner selects it.'
        else
            this.defaultNote.textContent = 'This profile is not saved yet.'
    }

    private renderEditor(): void {
        const draft = this.draft

        if (!draft) {
            this.editor.replaceChildren()

            return
        }

        const html = this.html
        const content = html`
            <label className="user-portal-preference-field">
                <span>Profile name</span>
                <input
                    className="form-control"
                    required
                    maxlength="100"
                    value=${draft.name}
                    oninput=${(event: Event) => this.edit(() => void (draft.name = (event.currentTarget as HTMLInputElement).value.trim()))}
                />
            </label>
            <h3>Model classes</h3>
            <p className="user-portal-section-description">Each class covers a range of task complexity. Ranges can overlap, so a task can use any class whose range covers it.</p>
            ${draft.classes.map(
                (row, index) => this.renderClass(
                    draft,
                    row,
                    index,
                ),
            )}
            <div className="user-portal-preference-actions">
                ${this.rowButton(
                    'Add model class',
                    () => this.restructure(() => {
                        draft.classes.push({
                            id: crypto.randomUUID(),
                            label: '',
                            minComplexity: 0,
                            maxComplexity: 0,
                        })
                    }),
                )}
            </div>
            <h3>Model mappings</h3>
            <p className="user-portal-section-description">Assign each model to a class. Leave the harness empty to use the mapping under every harness. Name the provider when more than one provider serves the same model.</p>
            ${draft.models.map(
                (row, index) => this.renderModel(
                    draft,
                    row,
                    index,
                ),
            )}
            <div className="user-portal-preference-actions">
                ${this.rowButton(
                    'Add model mapping',
                    () => this.restructure(() => {
                        draft.models.push({
                            modelId: '',
                            modelClassId: draft.classes[0].id,
                        })
                    }),
                )}
            </div>
            <h3>Custom runners</h3>
            <p className="user-portal-section-description">Choose the model an enrolled runner profile runs. The runner uses that model's class unless you choose a different class here.</p>
            ${draft.customHarnesses.map(
                (row, index) => this.renderCustomHarness(
                    draft,
                    row,
                    index,
                ),
            )}
            <div className="user-portal-preference-actions">
                ${this.renderAddCustomHarness(draft)}
            </div>
            <h3>Routing priority</h3>
            <p className="user-portal-section-description">Rules are checked from the top. The first rule that matches an eligible model decides which one runs. A profile with no rules expresses no preference.</p>
            ${(draft.priority ?? []).map(
                (entry, index) => this.renderPriority(
                    draft,
                    entry,
                    index,
                ),
            )}
            <div className="user-portal-preference-actions">
                ${this.rowButton(
                    'Add routing rule',
                    () => this.restructure(() => {
                        draft.priority = [
                            ...(draft.priority ?? []),
                            {
                                kind: 'harness',
                                harness: 'lixpi',
                            },
                        ]
                    }),
                )}
            </div>
        `
        // A template with several roots returns them as a nested array.
        this.editor.replaceChildren(...([content].flat(Infinity) as Node[]))
        this.reflect()
    }

    // Typing a class name updates the class choices in place. Re-rendering
    // here would move focus away from the field being edited.
    private relabelClass(row: AgentModelClass): void {
        for (const option of this.editor.querySelectorAll<HTMLOptionElement>('option'))
            if (option.value === row.id)
                option.textContent = row.label || 'Unnamed class'
    }

    private rowButton(
        label: string,
        onClick: () => void,
        disabled = false,
    ): HTMLButtonElement {
        return createGentelellaButton({
            document: this.el.ownerDocument,
            label,
            type: 'button',
            disabled,
            onClick,
        }).el
    }

    private classOptions(
        draft: AccountModelProfileDraft,
        selectedId: string | undefined,
    ): HTMLOptionElement[] {
        const html = this.html

        return draft.classes.map(
            row => html`
                <option
                    value=${row.id}
                    selected=${row.id === selectedId}
                >${row.label || 'Unnamed class'}</option>
            ` as HTMLOptionElement,
        )
    }

    private renderClass(
        draft: AccountModelProfileDraft,
        row: AgentModelClass,
        index: number,
    ): HTMLElement {
        const html = this.html
        const inUse = draft.models.some(model => model.modelClassId === row.id)
            || draft.customHarnesses.some(mapping => mapping.modelClassId === row.id)

        return html`
            <div
                className="user-portal-preference-actions"
                role="group"
                aria-label=${`Model class ${index + 1}`}
            >
                <label className="user-portal-preference-field">
                    <span>Class name</span>
                    <input
                        className="form-control"
                        required
                        maxlength="100"
                        value=${row.label}
                        oninput=${(event: Event) =>
                            this.edit(() => {
                                row.label = (event.currentTarget as HTMLInputElement).value.trim()
                                this.relabelClass(row)
                            })}
                    />
                </label>
                <label className="user-portal-preference-field">
                    <span>Minimum complexity</span>
                    <input
                        className="form-control"
                        type="number"
                        step="any"
                        required
                        value=${Number.isFinite(row.minComplexity) ? row.minComplexity : ''}
                        oninput=${(event: Event) => this.edit(
                            () => void (row.minComplexity = (event.currentTarget as HTMLInputElement).valueAsNumber),
                        )}
                    />
                </label>
                <label className="user-portal-preference-field">
                    <span>Maximum complexity</span>
                    <input
                        className="form-control"
                        type="number"
                        step="any"
                        required
                        value=${Number.isFinite(row.maxComplexity) ? row.maxComplexity : ''}
                        oninput=${(event: Event) => this.edit(
                            () => void (row.maxComplexity = (event.currentTarget as HTMLInputElement).valueAsNumber),
                        )}
                    />
                </label>
                ${this.rowButton(
                    'Remove class',
                    () => this.restructure(() => void (draft.classes = draft.classes.filter(entry => entry !== row))),
                    draft.classes.length < 2 || inUse,
                )}
            </div>
        ` as HTMLElement
    }

    private renderModel(
        draft: AccountModelProfileDraft,
        row: AgentModelClassMapping,
        index: number,
    ): HTMLElement {
        const html = this.html

        return html`
            <div
                className="user-portal-preference-actions"
                role="group"
                aria-label=${`Model mapping ${index + 1}`}
            >
                <label className="user-portal-preference-field">
                    <span>Model ID</span>
                    <input
                        className="form-control"
                        required
                        maxlength="256"
                        value=${row.modelId}
                        oninput=${(event: Event) => this.edit(() => void (row.modelId = (event.currentTarget as HTMLInputElement).value.trim()))}
                    />
                </label>
                <label className="user-portal-preference-field">
                    <span>Provider</span>
                    <input
                        className="form-control"
                        maxlength="64"
                        pattern=${providerPattern}
                        placeholder="Any provider"
                        value=${row.provider ?? ''}
                        oninput=${(event: Event) => this.edit(
                            () => void (row.provider = (event.currentTarget as HTMLInputElement).value.trim() || undefined),
                        )}
                    />
                </label>
                <label className="user-portal-preference-field">
                    <span>Harness</span>
                    <select
                        className="form-control"
                        onchange=${(event: Event) => this.edit(
                            () => void (row.harness = ((event.currentTarget as HTMLSelectElement).value || undefined) as NativeHarness | undefined),
                        )}
                    >
                        <option
                            value=""
                            selected=${row.harness === undefined}
                        >Every harness</option>
                        ${nativeHarnesses.map(
                            choice => html`
                                <option
                                    value=${choice.value}
                                    selected=${choice.value === row.harness}
                                >${choice.label}</option>
                            `,
                        )}
                    </select>
                </label>
                <label className="user-portal-preference-field">
                    <span>Model class</span>
                    <select
                        className="form-control"
                        onchange=${(event: Event) => this.restructure(
                            () => void (row.modelClassId = (event.currentTarget as HTMLSelectElement).value),
                        )}
                    >
                        ${this.classOptions(draft, row.modelClassId)}
                    </select>
                </label>
                ${this.rowButton('Remove mapping', () => this.restructure(() => void (draft.models = draft.models.filter(entry => entry !== row))))}
            </div>
        ` as HTMLElement
    }

    private renderCustomHarness(
        draft: AccountModelProfileDraft,
        row: AgentCustomHarnessModelMapping,
        index: number,
    ): HTMLElement {
        const html = this.html
        const choices = [
            ...new Map(
                [...this.runnerProfiles, row].map(item => [runnerKey(item), item]),
            ).values(),
        ]

        return html`
            <div
                className="user-portal-preference-actions"
                role="group"
                aria-label=${`Custom runner mapping ${index + 1}`}
            >
                <label className="user-portal-preference-field">
                    <span>Enrolled runner profile</span>
                    <select
                        className="form-control"
                        onchange=${(event: Event) => {
                            const chosen = choices.find(item => runnerKey(item) === (event.currentTarget as HTMLSelectElement).value)

                            if (chosen)
                                this.edit(() => {
                                    row.runnerId = chosen.runnerId
                                    row.profileId = chosen.profileId
                                })
                        }}
                    >
                        ${choices.map(
                            item => html`
                                <option
                                    value=${runnerKey(item)}
                                    selected=${runnerKey(item) === runnerKey(row)}
                                >${item.profileId} (${item.runnerId})</option>
                            `,
                        )}
                    </select>
                </label>
                <label className="user-portal-preference-field">
                    <span>Underlying model ID</span>
                    <input
                        className="form-control"
                        required
                        maxlength="256"
                        value=${row.modelId}
                        oninput=${(event: Event) => this.edit(() => void (row.modelId = (event.currentTarget as HTMLInputElement).value.trim()))}
                    />
                </label>
                <label className="user-portal-preference-field">
                    <span>Model class</span>
                    <select
                        className="form-control"
                        onchange=${(event: Event) => this.restructure(
                            () => void (row.modelClassId = (event.currentTarget as HTMLSelectElement).value || undefined),
                        )}
                    >
                        <option
                            value=""
                            selected=${row.modelClassId === undefined}
                        >Use the model's mapped class</option>
                        ${this.classOptions(draft, row.modelClassId)}
                    </select>
                </label>
                ${this.rowButton(
                    'Remove runner mapping',
                    () => this.restructure(() => void (draft.customHarnesses = draft.customHarnesses.filter(entry => entry !== row))),
                )}
            </div>
        ` as HTMLElement
    }

    private renderAddCustomHarness(draft: AccountModelProfileDraft): HTMLButtonElement {
        const available = this.runnerProfiles.find(candidate => !draft.customHarnesses.some(row => runnerKey(row) === runnerKey(candidate)))

        return this.rowButton(
            'Add runner mapping',
            () => {
                if (available)
                    this.restructure(() => {
                        draft.customHarnesses.push({
                            runnerId: available.runnerId,
                            profileId: available.profileId,
                            modelId: '',
                        })
                    })
            },
            !available,
        )
    }

    private replacePriority(
        draft: AccountModelProfileDraft,
        index: number,
        entry: AgentModelRoutingPriority,
    ): void {
        draft.priority = (draft.priority ?? []).with(index, entry)
    }

    private movePriority(
        draft: AccountModelProfileDraft,
        index: number,
        offset: number,
    ): void {
        const rules = [...(draft.priority ?? [])]
        const target = index + offset
        const moved = rules[index]
        const displaced = rules[target]

        if (
            !moved
            || !displaced
        )
            return

        rules[target] = moved
        rules[index] = displaced
        draft.priority = rules
    }

    private mappedModelIds(draft: AccountModelProfileDraft): string[] {
        return [
            ...new Set([
                ...draft.models.map(row => row.modelId),
                ...draft.customHarnesses.map(row => row.modelId),
            ]),
        ].filter(Boolean)
    }

    private renderPriorityFields(
        draft: AccountModelProfileDraft,
        entry: AgentModelRoutingPriority,
        index: number,
    ): HTMLElement {
        const html = this.html

        if (entry.kind === 'model') {
            // Mapped model IDs can change while this rule is on screen, so the
            // choices are rebuilt whenever the list receives focus.
            const fill = (select: HTMLSelectElement): void => {
                const chosen = (draft.priority?.[index] as Extract<AgentModelRoutingPriority, { kind: 'model' }> | undefined)?.modelId ?? ''
                const models = this.mappedModelIds(draft)
                const listed = models.includes(chosen) ? models : [...models, chosen].filter(Boolean)
                select.replaceChildren(
                    html`
                        <option
                            value=""
                            selected=${!chosen}
                            disabled
                        >Choose a mapped model</option>
                    ` as HTMLOptionElement,
                    ...listed.map(
                        modelId => html`
                            <option
                                value=${modelId}
                                selected=${modelId === chosen}
                            >${modelId}</option>
                        ` as HTMLOptionElement,
                    ),
                )
            }
            const select = html`
                <select
                    className="form-control"
                    required
                    onfocus=${(event: Event) => fill(event.currentTarget as HTMLSelectElement)}
                    onchange=${(event: Event) =>
                        this.edit(
                            () => this.replacePriority(
                                draft,
                                index,
                                {
                                    kind: 'model',
                                    modelId: (event.currentTarget as HTMLSelectElement).value,
                                },
                            ),
                        )}
                ></select>
            ` as HTMLSelectElement
            fill(select)

            return html`
                <label className="user-portal-preference-field">
                    <span>Model</span>
                    ${select}
                </label>
            ` as HTMLElement
        }

        if (entry.kind === 'provider')
            return html`
                <label className="user-portal-preference-field">
                    <span>Provider</span>
                    <input
                        className="form-control"
                        required
                        maxlength="64"
                        pattern=${providerPattern}
                        value=${entry.provider}
                        oninput=${(event: Event) =>
                            this.edit(
                                () => this.replacePriority(
                                    draft,
                                    index,
                                    {
                                        kind: 'provider',
                                        provider: (event.currentTarget as HTMLInputElement).value.trim(),
                                    },
                                ),
                            )}
                    />
                </label>
            ` as HTMLElement

        const readHarness = (form: HTMLElement): AgentModelRoutingPriority => {
            const harness = form.querySelector<HTMLSelectElement>('select[name="routing-harness"]')!.value as ConversationParticipantHarness
            const authMode = form.querySelector<HTMLSelectElement>('select[name="routing-auth-mode"]')!.value as AgentOrchestrationAuthMode | ''

            return {
                kind: 'harness',
                harness,
                ...(authMode ? { authMode } : {}),
            }
        }
        const fields = html`
            <span className="user-portal-preference-actions">
                <label className="user-portal-preference-field">
                    <span>Harness</span>
                    <select
                        className="form-control"
                        name="routing-harness"
                        onchange=${() => this.edit(
                            () => this.replacePriority(
                                draft,
                                index,
                                readHarness(fields),
                            ),
                        )}
                    >
                        ${priorityHarnesses.map(
                            choice => html`
                                <option
                                    value=${choice.value}
                                    selected=${choice.value === entry.harness}
                                >${choice.label}</option>
                            `,
                        )}
                    </select>
                </label>
                <label className="user-portal-preference-field">
                    <span>Connection</span>
                    <select
                        className="form-control"
                        name="routing-auth-mode"
                        onchange=${() => this.edit(
                            () => this.replacePriority(
                                draft,
                                index,
                                readHarness(fields),
                            ),
                        )}
                    >
                        <option
                            value=""
                            selected=${entry.authMode === undefined}
                        >Any connection</option>
                        ${authModes.map(
                            choice => html`
                                <option
                                    value=${choice.value}
                                    selected=${choice.value === entry.authMode}
                                >${choice.label}</option>
                            `,
                        )}
                    </select>
                </label>
            </span>
        ` as HTMLElement

        return fields
    }

    private renderPriority(
        draft: AccountModelProfileDraft,
        entry: AgentModelRoutingPriority,
        index: number,
    ): HTMLElement {
        const html = this.html
        const count = draft.priority?.length ?? 0
        const replacement = (kind: AgentModelRoutingPriority['kind']): AgentModelRoutingPriority => {
            if (kind === 'model')
                return {
                    kind,
                    modelId: this.mappedModelIds(draft)[0] ?? '',
                }

            if (kind === 'provider')
                return {
                    kind,
                    provider: '',
                }

            return {
                kind: 'harness',
                harness: 'lixpi',
            }
        }

        return html`
            <div
                className="user-portal-preference-actions"
                role="group"
                aria-label=${`Routing rule ${index + 1}`}
            >
                <label className="user-portal-preference-field">
                    <span>${`Rule ${index + 1}: match by`}</span>
                    <select
                        className="form-control"
                        onchange=${(event: Event) => this.restructure(
                            () => this.replacePriority(
                                draft,
                                index,
                                replacement((event.currentTarget as HTMLSelectElement).value as AgentModelRoutingPriority['kind']),
                            ),
                        )}
                    >
                        ${priorityKinds.map(
                            choice => html`
                                <option
                                    value=${choice.value}
                                    selected=${choice.value === entry.kind}
                                >${choice.label}</option>
                            `,
                        )}
                    </select>
                </label>
                ${this.renderPriorityFields(
                    draft,
                    entry,
                    index,
                )}
                ${this.rowButton(
                    'Move up',
                    () => this.restructure(
                        () => this.movePriority(
                            draft,
                            index,
                            -1,
                        ),
                    ),
                    index === 0,
                )}
                ${this.rowButton(
                    'Move down',
                    () => this.restructure(
                        () => this.movePriority(
                            draft,
                            index,
                            1,
                        ),
                    ),
                    index === count - 1,
                )}
                ${this.rowButton(
                    'Remove rule',
                    () => this.restructure(() => void (draft.priority = (draft.priority ?? []).filter((_, position) => position !== index))),
                )}
            </div>
        ` as HTMLElement
    }

    destroy(): void {
        this.destroyed = true
        this.unsubscribe()
        this.loadMore.destroy()
        this.createProfile.destroy()
        this.duplicateProfile.destroy()
        this.makeDefault.destroy()
        this.removeProfile.destroy()
        this.confirmRemove.destroy()
        this.cancelRemove.destroy()
        this.saveProfile.destroy()
        this.discardChanges.destroy()
        this.reloadProfiles.destroy()
        this.el.remove()
    }
}
