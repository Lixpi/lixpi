import {
    isAgentModelComplexity,
    type AccountModelProfile,
    type AccountModelProfileDefault,
    type AccountModelProfilesPage,
    type AgentModelConfigurationProfile,
    type AgentOrchestrationOptions,
} from '@lixpi/constants'
import {
    type UserStateStore,
    type WebClientUserService,
} from '@lixpi/auth-client'
import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import {
    createButton,
    type ButtonInstance,
} from '@lixpi/ui-kit/components/button'
import {
    type SlidingDropdownInstance,
} from '@lixpi/ui-kit/components/sliding-dropdown'
import {
    ModelProfileMatrix,
    mountModelProfileDropdown,
} from './modelProfileMatrix.ts'

import './modelProfileMenu.scss'

type ProfileService = Pick<WebClientUserService, 'listModelProfiles' | 'getModelProfile' | 'updateModelProfile' | 'getAgentOrchestrationOptions'>
type MenuOptions = {
    document: Document
    getSelectedProfileId: () => string | undefined
    setSelectedProfileId: (profileId: string | undefined) => void
    onLayoutChange: () => void
}

type Draft = {
    profile: AgentModelConfigurationProfile
    revision: number
    dirty: boolean
    conflict: boolean
}

const inheritedProfile = {
    value: '',
    label: 'Use inherited profile',
}
const providerPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

const conflictMessage = 'This profile changed in another window. Discard your edits and reload it to edit the saved version.'
const errorMessages: Record<string, string> = {
    ACCOUNT_MODEL_PROFILE_INVALID: 'Check that every class has a name and range and every mapping names a model.',
    ACCOUNT_MODEL_PROFILE_COMPLEXITY_INVALID: 'Enter a valid complexity range from minimum to maximum.',
    ACCOUNT_MODEL_PROFILE_NOT_FOUND: 'This profile was deleted in another window.',
    ACCOUNT_RUNNER_ENROLLMENT_UNAVAILABLE: 'Runner enrollment is unavailable. Try saving again later.',
    ACCOUNT_RUNNER_PROFILE_UNAVAILABLE: 'A mapped runner is no longer enrolled. Check its mapping in Preferences.',
}

const profileProblem = (profile: AgentModelConfigurationProfile): string | undefined => {
    if (
        !profile.name
        || profile.name.length > 100
    )
        return 'Enter a profile name of 1 to 100 characters.'

    for (const row of profile.classes) {
        if (
            !row.label
            || row.label.length > 100
        )
            return 'Enter a class name of 1 to 100 characters.'

        if (
            !isAgentModelComplexity(row.minComplexity)
            || !isAgentModelComplexity(row.maxComplexity)
            || row.minComplexity > row.maxComplexity
        )
            return `Enter a valid complexity range for "${row.label}".`
    }

    const mappings = new Set<string>()

    for (const row of profile.models) {
        if (
            !row.modelId
            || row.modelId.length > 256
        )
            return 'Enter a model ID of 1 to 256 characters.'

        if (
            row.provider
            && !providerPattern.test(row.provider)
        )
            return `Enter a valid provider for "${row.modelId}".`

        const key = JSON.stringify([row.harness ?? null, row.modelId])

        if (mappings.has(key))
            return `"${row.modelId}" is mapped twice for the same harness.`

        mappings.add(key)
    }

    for (const row of profile.customHarnesses) {
        if (
            !row.modelId
            || row.modelId.length > 256
        )
            return 'Enter a model ID for every custom runner.'

        if (
            !row.modelClassId
            && !mappings.has(
                JSON.stringify([null, row.modelId]),
            )
        )
            return `The custom runner "${row.profileId}" needs a mapping for "${row.modelId}" under every harness.`
    }

    const mappedModels = new Set([
        ...profile.models.map(row => row.modelId),
        ...profile.customHarnesses.map(row => row.modelId),
    ])

    const rules = new Set<string>()

    for (const entry of profile.priority ?? []) {
        if (
            entry.kind === 'model'
            && !mappedModels.has(entry.modelId)
        )
            return 'Choose a mapped model for every model routing rule.'

        if (
            entry.kind === 'provider'
            && !providerPattern.test(entry.provider)
        )
            return 'Enter a valid provider for every provider routing rule.'

        const key = JSON.stringify(entry)

        if (rules.has(key))
            return 'Remove the duplicate routing rule.'

        rules.add(key)
    }

    return undefined
}

export class ModelProfileMenu {
    readonly dom: HTMLElement

    private readonly html: ReturnType<typeof createDocumentHtml>
    private readonly controls: HTMLElement
    private readonly selector: HTMLElement
    private readonly editor: HTMLElement
    private readonly status: HTMLElement
    private readonly more: ButtonInstance
    private readonly retry: ButtonInstance
    private readonly save: ButtonInstance
    private readonly discard: ButtonInstance
    private readonly unsubscribe: () => void
    private readonly records = new Map<string, AccountModelProfile>()
    private readonly drafts = new Map<string, Draft>()
    private profileDropdown?: SlidingDropdownInstance
    private matrix?: ModelProfileMatrix
    private runnerProfiles: AgentOrchestrationOptions['profiles'] = []
    private runnerProfilesRequested = false
    private unavailableId?: string
    private defaultProfile?: AccountModelProfileDefault
    private catalogRevision?: number
    private cursor?: string
    private userId?: string
    private loaded = false
    private busy = false
    private disposed = false

    constructor(
        private readonly options: MenuOptions,
        private readonly user: ProfileService,
        store: UserStateStore,
    ) {
        this.html = createDocumentHtml(options.document)
        const html = this.html
        this.selector = html`<div className="model-profile-menu-field"></div>`
        this.editor = html`<div className="model-profile-menu-editor"></div>`
        this.status = html`
            <p
                className="model-profile-menu-status"
                role="status"
            ></p>
        `
        this.more = this.button('Load more profiles', () => void this.run(this.loadMore))
        this.retry = this.button('Reload profiles', () => void this.run(this.loadProfiles))
        this.save = this.button(
            'Save profile',
            () => void this.saveProfile(),
            'primary',
        )
        this.discard = this.button('Discard edits', () => void this.discardEdits())
        this.controls = html`
            <div className="model-profile-menu-section">
                ${this.selector}
                <div className="model-profile-menu-actions">
                    ${this.more.element}
                    ${this.retry.element}
                </div>
                ${this.editor}
                <div className="model-profile-menu-actions">
                    ${this.save.element}
                    ${this.discard.element}
                </div>
            </div>
        `
        this.dom = html`
            <section
                className="ai-prompt-model-profile-menu"
                contenteditable="false"
            >
                ${this.controls}
                ${this.status}
            </section>
        `
        this.reflect()
        this.unsubscribe = store.subscribe(({ data: { userId } }) => {
            if (userId === this.userId)
                return

            if (this.userId)
                this.options.setSelectedProfileId(undefined)

            this.userId = userId
            this.loaded = false
            this.busy = false
            this.records.clear()
            this.drafts.clear()
            this.unavailableId = undefined
            this.runnerProfiles = []
            this.runnerProfilesRequested = false
            this.cursor = undefined
            this.defaultProfile = undefined
            this.catalogRevision = undefined
            this.status.textContent = ''
            this.render()
        })
    }

    private current(userId: string): boolean {
        return !this.disposed && this.userId === userId
    }

    open = (): void => {
        if (!this.loaded)
            void this.run(this.loadProfiles)

        if (
            this.userId
            && !this.runnerProfilesRequested
        )
            void this.loadRunnerProfiles(this.userId)

        this.profileDropdown?.render()
        this.matrix?.remeasure()
    }

    private async loadRunnerProfiles(userId: string): Promise<void> {
        this.runnerProfilesRequested = true

        try {
            const options = await this.user.getAgentOrchestrationOptions()

            if (this.current(userId)) {
                this.runnerProfiles = options.profiles.filter(profile => profile.location === 'customer')

                if (!this.selectedDraft()?.dirty)
                    this.matrix?.render()
            }
        } catch {
            if (this.current(userId))
                this.runnerProfilesRequested = false
        }
    }

    closeMenus = (): void => {
        this.profileDropdown?.setOpen(false)
        this.matrix?.closeMenus()
    }

    destroy = (): void => {
        this.disposed = true
        this.unsubscribe()
        this.profileDropdown?.destroy()
        this.matrix?.destroy()
        this.more.destroy()
        this.retry.destroy()
        this.save.destroy()
        this.discard.destroy()
        this.dom.remove()
    }

    private async run(task: (userId: string) => Promise<void>): Promise<void> {
        const userId = this.userId

        if (
            this.disposed
            || this.busy
        )
            return

        if (!userId) {
            this.status.textContent = 'Sign in to load your saved model profiles.'
            this.options.onLayoutChange()

            return
        }

        this.busy = true
        this.closeMenus()
        this.status.textContent = this.loaded ? '' : 'Loading saved model profiles…'
        this.reflect()

        try {
            await task(userId)
        } catch (error) {
            if (!this.current(userId))
                return

            const code = error instanceof Error ? error.message : ''
            const draft = this.selectedDraft()

            if (
                draft
                && code === 'ACCOUNT_MODEL_PROFILE_STALE'
            ) {
                draft.conflict = true
                this.status.textContent = conflictMessage
            } else {
                if (code === 'ACCOUNT_MODEL_PROFILE_NOT_FOUND') {
                    this.unavailableId = this.options.getSelectedProfileId()

                    if (draft)
                        draft.conflict = true
                }

                this.status.textContent = errorMessages[code] ?? 'Could not load or save model profiles. Try again.'
            }
        } finally {
            if (this.current(userId)) {
                this.busy = false
                this.reflect()
            }
        }
    }

    private remember(page: AccountModelProfilesPage): void {
        for (const record of page.profiles)
            this.records.set(record.profile.id, record)

        this.cursor = page.cursor
        this.catalogRevision = page.catalogRevision
        this.rememberDefault(page.default)
    }

    private rememberDefault(pointer: AccountModelProfileDefault): void {
        if (
            !this.defaultProfile
            || pointer.revision >= this.defaultProfile.revision
        )
            this.defaultProfile = pointer
    }

    private loadProfiles = async (userId: string): Promise<void> => {
        const page = await this.user.listModelProfiles()

        if (!this.current(userId))
            return

        const profiles = new Map(
            page.profiles.map(record => [record.profile.id, record]),
        )
        let pointer = page.default
        const selectedId = this.options.getSelectedProfileId()
        let unavailableId: string | undefined
        const ids = new Set([
            pointer.profileId,
            selectedId,
        ])

        for (const id of ids) {
            if (
                !id
                || profiles.has(id)
            )
                continue

            try {
                const result = await this.user.getModelProfile(id)

                if (!this.current(userId))
                    return

                profiles.set(id, result.profile)

                if (result.default.revision >= pointer.revision)
                    pointer = result.default
            } catch (error) {
                if (!(error instanceof Error && error.message === 'ACCOUNT_MODEL_PROFILE_NOT_FOUND'))
                    throw error

                if (!this.current(userId))
                    return

                if (id === selectedId)
                    unavailableId = id
            }
        }

        this.records.clear()
        this.remember({
            ...page,
            profiles: [...profiles.values()],
            default: pointer,
        })
        this.unavailableId = unavailableId
        const missingDraft = unavailableId ? this.drafts.get(unavailableId) : undefined

        if (missingDraft)
            missingDraft.conflict = true

        this.loaded = true
        this.status.textContent = unavailableId ? errorMessages.ACCOUNT_MODEL_PROFILE_NOT_FOUND : ''
        this.render()
    }

    private loadMore = async (userId: string): Promise<void> => {
        if (!this.cursor)
            return

        let page: AccountModelProfilesPage

        try {
            page = await this.user.listModelProfiles({ cursor: this.cursor })
        } catch (error) {
            if (!(error instanceof Error && error.message === 'ACCOUNT_MODEL_PROFILE_CURSOR_INVALID'))
                throw error

            if (this.current(userId))
                await this.loadProfiles(userId)

            return
        }

        if (!this.current(userId))
            return

        if (page.catalogRevision !== this.catalogRevision) {
            await this.loadProfiles(userId)

            return
        }

        this.remember(page)
        this.renderSelector()
    }

    private selectedDraft(): Draft | undefined {
        const id = this.options.getSelectedProfileId()

        return id ? this.drafts.get(id) : undefined
    }

    private async saveProfile(): Promise<void> {
        const draft = this.selectedDraft()

        if (
            !draft?.dirty
            || draft.conflict
        )
            return

        const problem = profileProblem(draft.profile)

        if (problem) {
            this.status.textContent = problem
            this.options.onLayoutChange()

            return
        }

        await this.run(async userId => {
            const result = await this.user.updateModelProfile(
                structuredClone(draft.profile),
                draft.revision,
            )

            if (!this.current(userId))
                return

            this.rememberDefault(result.default)
            this.records.set(result.profile.profile.id, result.profile)
            this.drafts.delete(draft.profile.id)
            this.status.textContent = 'Profile saved.'
            this.render()
        })
    }

    private async discardEdits(): Promise<void> {
        const draft = this.selectedDraft()

        if (!draft)
            return

        if (!draft.conflict) {
            this.drafts.delete(draft.profile.id)
            this.status.textContent = ''
            this.renderEditor()

            return
        }

        await this.run(async userId => {
            try {
                const result = await this.user.getModelProfile(draft.profile.id)

                if (!this.current(userId))
                    return

                this.records.set(draft.profile.id, result.profile)
                this.rememberDefault(result.default)
            } catch (error) {
                if (!(error instanceof Error && error.message === 'ACCOUNT_MODEL_PROFILE_NOT_FOUND'))
                    throw error

                if (!this.current(userId))
                    return

                this.records.delete(draft.profile.id)
                this.unavailableId = draft.profile.id
                this.status.textContent = errorMessages.ACCOUNT_MODEL_PROFILE_NOT_FOUND
            }

            this.drafts.delete(draft.profile.id)
            this.render()
        })
    }

    private render(): void {
        this.renderSelector()
        this.renderEditor()
    }

    private renderSelector(): void {
        this.profileDropdown?.destroy()
        this.profileDropdown = undefined
        this.selector.replaceChildren()

        if (!this.loaded)
            return

        const selectedId = this.options.getSelectedProfileId() ?? inheritedProfile.value
        const profiles = new Map(
            [...this.records.values()].map(({ profile }) => [profile.id, profile]),
        )

        for (const { profile } of this.drafts.values())
            profiles.set(profile.id, profile)

        const choices = [
            inheritedProfile,
            ...Array.from(
                profiles.values(),
                ({
                    id,
                    name,
                }) => ({
                    value: id,
                    label: id === this.defaultProfile?.profileId ? `${name} (account default)` : name,
                }),
            ),
        ]

        if (
            selectedId
            && !profiles.has(selectedId)
        )
            choices.push({
                value: selectedId,
                label: 'Unavailable profile',
            })

        const html = this.html
        const host = html`<div></div>` as HTMLElement
        this.selector.replaceChildren(html`<span>Model profile for new chats</span>`, host)
        const dropdown = mountModelProfileDropdown(
            host,
            {
                label: 'Model profile for new chats',
                options: choices,
                selectedValue: selectedId,
                width: 234,
                onChange: id => {
                    if (this.busy)
                        return

                    this.options.setSelectedProfileId(id || undefined)
                    this.status.textContent = id
                        && id === this.unavailableId
                        ? errorMessages.ACCOUNT_MODEL_PROFILE_NOT_FOUND
                        : this.selectedDraft()?.conflict
                            ? conflictMessage
                            : ''
                    this.renderEditor()
                },
            },
        )
        dropdown.render()
        this.profileDropdown = dropdown
    }

    private reflect(): void {
        const draft = this.selectedDraft()
        this.controls.inert = this.busy
        this.more.element.hidden = !this.cursor
        this.retry.element.hidden = this.loaded || this.busy
        this.editor.inert = Boolean(draft?.conflict)
        this.save.element.hidden = !this.matrix
        this.save.setDisabled(!draft?.dirty || draft.conflict)
        this.discard.element.hidden = !draft?.dirty
        this.discard.setLabel(draft?.conflict ? 'Discard edits and reload' : 'Discard edits')
        this.options.onLayoutChange()
    }

    private renderEditor(): void {
        this.matrix?.destroy()
        this.matrix = undefined
        const id = this.options.getSelectedProfileId()
        const record = id ? this.records.get(id) : undefined
        const draft = this.selectedDraft() ?? (record
            ? {
                profile: structuredClone(record.profile),
                revision: record.revision,
                dirty: false,
                conflict: false,
            }
            : undefined)

        if (draft) {
            this.matrix = new ModelProfileMatrix({
                document: this.options.document,
                profile: draft.profile,
                canEdit: () => !this.busy && !draft.conflict,
                listRunnerProfiles: () => this.runnerProfiles,
                onEdit: () => {
                    draft.dirty = true
                    this.drafts.set(draft.profile.id, draft)
                    this.status.textContent = ''
                    this.reflect()
                },
                onLayoutChange: this.options.onLayoutChange,
            })
            const html = this.html
            this.editor.replaceChildren(html`<p>Saved edits apply to all chats using this profile.</p>`, this.matrix.dom)
            this.matrix.remeasure()
        } else
            this.editor.replaceChildren()

        this.reflect()
    }

    private button(
        label: string,
        onClick: () => void,
        variant: 'primary' | 'secondary' = 'secondary',
    ): ButtonInstance {
        return createButton({
            document: this.options.document,
            label,
            onClick,
            variant,
            size: 'x-small',
        })
    }
}
