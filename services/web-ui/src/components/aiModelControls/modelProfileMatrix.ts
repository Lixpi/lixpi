import {
    defaultAgentModelConfigurations,
    type AgentCustomHarnessModelMapping,
    type AgentModelClass,
    type AgentModelClassMapping,
    type AgentModelConfigurationProfile,
    type AgentModelRoutingPriority,
    type AgentOrchestrationAuthMode,
    type AgentOrchestrationOptions,
    type ConversationParticipantHarness,
} from '@lixpi/constants'
import { PromptControlPortalScope } from '@lixpi/canvas-components/workspace/composer'
import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import { createButton } from '@lixpi/ui-kit/components/button'
import {
    createSlidingDropdown,
    type SlidingDropdownInstance,
    type SlidingDropdownOption,
} from '@lixpi/ui-kit/components/sliding-dropdown'
import {
    createTextInput,
    type TextInputConfig,
} from '@lixpi/ui-kit/components/text-input'

// @ts-ignore - runtime import
import { select } from 'd3-selection'

import { aiModelsStore } from '$src/stores/aiModelsStore.ts'
import { getModelOptionsForCapability } from './aiModelControls.ts'

type RunnerProfile = Pick<AgentOrchestrationOptions['profiles'][number], 'runnerId' | 'profileId'>
type NativeHarness = NonNullable<AgentModelClassMapping['harness']>
type Disposable = { destroy: () => void }

const harnessChoices: SlidingDropdownOption<NativeHarness>[] = [
    {
        label: 'Lixpi',
        value: 'lixpi',
    },
    {
        label: 'Claude Code',
        value: 'claude-code',
    },
    {
        label: 'Codex',
        value: 'codex',
    },
]
const routingHarnesses: SlidingDropdownOption<ConversationParticipantHarness>[] = [
    ...harnessChoices,
    {
        label: 'Custom agents',
        value: 'custom',
    },
]
const authChoices: SlidingDropdownOption<AgentOrchestrationAuthMode | ''>[] = [
    {
        label: 'Any authentication',
        value: '',
    },
    {
        label: 'My provider account',
        value: 'customer-sign-in',
    },
    {
        label: 'My API key',
        value: 'customer-api-key',
    },
    {
        label: 'Lixpi metered usage',
        value: 'lixpi-metered',
    },
]
const priorityKinds: SlidingDropdownOption<AgentModelRoutingPriority['kind']>[] = [
    {
        label: 'Model',
        value: 'model',
    },
    {
        label: 'Harness',
        value: 'harness',
    },
    {
        label: 'Provider',
        value: 'provider',
    },
]
const manualModel = '\u0000'
const runnerKey = ({
    runnerId,
    profileId,
}: RunnerProfile): string => JSON.stringify([runnerId, profileId])

export const mountModelProfileDropdown = <Value extends string>(
    host: HTMLElement,
    config: {
        label: string
        options: SlidingDropdownOption<Value>[]
        selectedValue: Value
        onChange: (value: Value) => void
        width?: number
    },
): SlidingDropdownInstance<Value> => {
    const portalScope = new PromptControlPortalScope(host)

    return createSlidingDropdown(
        select(host).append('svg'),
        {
            ...portalScope.options,
            id: crypto.randomUUID(),
            x: 0,
            y: 0,
            width: config.width ?? 166,
            height: 36,
            ariaLabel: config.label,
            options: config.options,
            selectedValue: config.selectedValue,
            onChange: config.onChange,
        },
    )
}

export class ModelProfileMatrix {
    readonly dom: HTMLElement

    private readonly html: ReturnType<typeof createDocumentHtml>
    private readonly controls: Disposable[] = []
    private readonly classOptions = new Map<string, SlidingDropdownOption>()
    private dropdowns: Array<Pick<SlidingDropdownInstance, 'render' | 'setOpen'>> = []
    private readonly manualFields = new WeakSet<object>()

    constructor(
        private readonly config: {
            document: Document
            profile: AgentModelConfigurationProfile
            listRunnerProfiles: () => RunnerProfile[]
            canEdit: () => boolean
            onEdit: () => void
            onLayoutChange: () => void
        },
    ) {
        this.html = createDocumentHtml(config.document)
        const html = this.html
        this.dom = html`<div className="model-profile-menu-section"></div>`
        this.render()
    }

    render(): void {
        this.clearControls()
        const html = this.html
        const profile = this.config.profile

        this.classOptions.clear()

        for (const row of profile.classes)
            this.classOptions.set(
                row.id,
                {
                    value: row.id,
                    label: row.label || 'Unnamed class',
                },
            )

        const availableRunners = this.config.listRunnerProfiles()
            .filter(candidate => !profile.customHarnesses.some(row => runnerKey(row) === runnerKey(candidate)))
        const addRunner = this.button(
            'Add runner mapping',
            () => this.restructure(() => {
                const [runner] = availableRunners

                if (runner)
                    profile.customHarnesses.push({
                        runnerId: runner.runnerId,
                        profileId: runner.profileId,
                        modelId: '',
                    })
            }),
            availableRunners.length === 0,
        )
        this.dom.replaceChildren(
            this.field(
                'Profile name',
                profile.name,
                value => this.edit(() => void (profile.name = value.trim())),
            ),
            html`<h3>Task complexity classes</h3>`,
            this.rows(
                profile.classes.map(row => this.classRow(row)),
            ),
            this.button(
                'Add class',
                () => this.restructure(() => {
                    profile.classes.push({
                        id: crypto.randomUUID(),
                        label: '',
                        minComplexity: 0,
                        maxComplexity: 0,
                    })
                }),
            ),
            html`<h3>Model mappings</h3>`,
            this.rows(
                profile.models.map(row => this.modelRow(row)),
            ),
            this.button(
                'Add model mapping',
                () => this.restructure(() => {
                    profile.models.push({
                        modelId: '',
                        modelClassId: profile.classes[0].id,
                    })
                }),
            ),
            html`<h3>Custom runners</h3>`,
            this.rows(
                profile.customHarnesses.map(row => this.runnerRow(row)),
            ),
            addRunner,
            html`<h3>Routing priority</h3>`,
            this.rows(
                (profile.priority ?? []).map((entry, index) => this.priorityRow(entry, index)),
            ),
            this.button(
                'Add routing rule',
                () => this.restructure(() => {
                    profile.priority = [
                        ...(profile.priority ?? []),
                        {
                            kind: 'harness',
                            harness: 'lixpi',
                        },
                    ]
                }),
            ),
        )
        this.remeasure()
        this.config.onLayoutChange()
    }

    remeasure(): void {
        for (const dropdown of this.dropdowns)
            dropdown.render()
    }

    closeMenus(): void {
        for (const dropdown of this.dropdowns)
            dropdown.setOpen(false)
    }

    destroy(): void {
        this.clearControls()
        this.dom.remove()
    }

    private clearControls(): void {
        for (const control of this.controls)
            control.destroy()

        this.controls.length = 0
        this.dropdowns = []
    }

    private edit(action: () => void): void {
        if (!this.config.canEdit())
            return

        action()
        this.config.onEdit()
    }

    private restructure(action: () => void): void {
        this.edit(action)
        this.render()
    }

    private classRow(row: AgentModelClass): HTMLElement {
        const profile = this.config.profile
        const inUse = profile.models.some(model => model.modelClassId === row.id)
            || profile.customHarnesses.some(model => model.modelClassId === row.id)

        return this.row(
            [
                this.field(
                    'Class name',
                    row.label,
                    value => this.edit(() => {
                        row.label = value.trim()
                        this.classOptions.get(row.id)!.label = row.label || 'Unnamed class'
                    }),
                    { onChange: () => this.remeasure() },
                ),
                this.numberField(
                    row,
                    'minComplexity',
                    'Minimum complexity',
                ),
                this.numberField(
                    row,
                    'maxComplexity',
                    'Maximum complexity',
                ),
            ],
            [
                this.button(
                    'Remove class',
                    () => this.restructure(() => void (profile.classes = profile.classes.filter(entry => entry !== row))),
                    inUse || profile.classes.length < 2,
                ),
            ],
        )
    }

    private numberField(
        row: AgentModelClass,
        key: 'minComplexity' | 'maxComplexity',
        label: string,
    ): HTMLElement {
        return this.field(
            label,
            Number.isFinite(row[key]) ? String(row[key]) : '',
            value => this.edit(() => void (row[key] = value === '' ? NaN : Number(value))),
            {
                type: 'number',
                step: 'any',
            },
        )
    }

    private classChoices(): SlidingDropdownOption[] {
        return [...this.classOptions.values()]
    }

    private modelRow(row: AgentModelClassMapping): HTMLElement {
        const profile = this.config.profile

        return this.row(
            [
                this.modelPicker(row),
                this.field(
                    'Provider',
                    row.provider ?? '',
                    value => this.edit(() => void (row.provider = value.trim() || undefined)),
                    { placeholder: 'Any provider' },
                ),
                this.choice(
                    'Model class',
                    this.classChoices(),
                    row.modelClassId,
                    value => this.restructure(() => void (row.modelClassId = value)),
                ),
                this.choice(
                    'Harness',
                    [{
                        label: 'Every harness',
                        value: '' as const,
                    }, ...harnessChoices],
                    row.harness ?? '',
                    value => this.edit(() => void (row.harness = value || undefined)),
                ),
            ],
            [
                this.button('Remove mapping', () => this.restructure(() => void (profile.models = profile.models.filter(entry => entry !== row)))),
            ],
        )
    }

    private modelPicker(
        row: { modelId: string },
        label = 'Model',
    ): HTMLElement {
        const html = this.html
        const ids = new Map<string, string>()

        for (const entry of defaultAgentModelConfigurations().profiles[0].models)
            ids.set(entry.modelId, entry.modelId)

        const catalog = getModelOptionsForCapability(
            aiModelsStore.getData(),
            'reasoning',
        )
        const catalogIds = new Set<string>()

        for (const option of catalog) {
            const label = option.title
                && !catalogIds.has(option.model)
                ? `${option.providerTitle} ${option.title}`
                : option.model
            ids.set(option.model, label)
            catalogIds.add(option.model)
        }

        for (const modelId of [...this.mappedModels(), row.modelId].filter(Boolean))
            if (!ids.has(modelId))
                ids.set(modelId, modelId)

        const custom = this.manualFields.has(row)
        const choices = [
            {
                label: 'Choose a model',
                value: '',
                disabled: true,
            },
            ...Array.from(
                ids,
                ([value, label]) => ({
                    value,
                    label,
                }),
            ),
            {
                label: 'Enter model ID',
                value: manualModel,
            },
        ]

        return html`
            <div className="model-profile-menu-field">
                ${this.choice(
                    label,
                    choices,
                    custom ? manualModel : row.modelId,
                    value => this.restructure(() => {
                        if (value === manualModel) {
                            this.manualFields.add(row)

                            return
                        }

                        this.manualFields.delete(row)
                        row.modelId = value
                    }),
                )}
                ${custom
                    ? this.field(
                        'Model ID',
                        row.modelId,
                        value => this.edit(() => void (row.modelId = value.trim())),
                    )
                    : null}
            </div>
        `
    }

    private runnerRow(row: AgentCustomHarnessModelMapping): HTMLElement {
        const profile = this.config.profile
        const candidates = [
            row,
            ...this.config.listRunnerProfiles().filter(candidate => !profile.customHarnesses.some(entry => runnerKey(entry) === runnerKey(candidate))),
        ]
        const choices = candidates.map(
            candidate => ({
                label: `${candidate.profileId} (${candidate.runnerId})`,
                value: runnerKey(candidate),
            }),
        )

        return this.row(
            [
                this.choice(
                    'Enrolled runner profile',
                    choices,
                    runnerKey(row),
                    value => {
                        const candidate = candidates.find(entry => runnerKey(entry) === value)

                        if (candidate)
                            this.edit(() => {
                                row.runnerId = candidate.runnerId
                                row.profileId = candidate.profileId
                            })
                    },
                ),
                this.modelPicker(row, 'Underlying model'),
                this.choice(
                    'Model class',
                    [{
                        label: "Use the model's mapped class",
                        value: '',
                    }, ...this.classChoices()],
                    row.modelClassId ?? '',
                    value => this.restructure(() => void (row.modelClassId = value || undefined)),
                ),
            ],
            [
                this.button(
                    'Remove runner mapping',
                    () => this.restructure(() => void (profile.customHarnesses = profile.customHarnesses.filter(entry => entry !== row))),
                ),
            ],
        )
    }

    private mappedModels(): string[] {
        const profile = this.config.profile

        return [...new Set([
            ...profile.models.map(row => row.modelId),
            ...profile.customHarnesses.map(row => row.modelId),
        ])].filter(Boolean)
    }

    private priorityChoice(entry: AgentModelRoutingPriority): HTMLElement[] {
        if (entry.kind === 'model') {
            const ids = [...new Set([
                ...this.mappedModels(),
                entry.modelId,
            ])].filter(Boolean)

            return [
                this.choice(
                    'Mapped model',
                    [
                        {
                            label: 'Choose a mapped model',
                            value: '',
                            disabled: true,
                        },
                        ...ids.map(
                            id => ({
                                label: id,
                                value: id,
                            }),
                        ),
                    ],
                    entry.modelId,
                    value => this.edit(() => void (entry.modelId = value)),
                ),
            ]
        }

        if (entry.kind === 'provider')
            return [
                this.field(
                    'Provider',
                    entry.provider,
                    value => this.edit(() => void (entry.provider = value.trim())),
                ),
            ]

        return [
            this.choice(
                'Harness',
                routingHarnesses,
                entry.harness,
                value => this.edit(() => void (entry.harness = value)),
            ),
            this.choice(
                'Authentication',
                authChoices,
                entry.authMode ?? '',
                value => this.edit(() => void (entry.authMode = value || undefined)),
            ),
        ]
    }

    private priorityRow(
        entry: AgentModelRoutingPriority,
        index: number,
    ): HTMLElement {
        const profile = this.config.profile
        const rules = profile.priority ?? []
        const chooseKind = (kind: AgentModelRoutingPriority['kind']): void => {
            const replacements: Record<AgentModelRoutingPriority['kind'], AgentModelRoutingPriority> = {
                model: {
                    kind: 'model',
                    modelId: this.mappedModels()[0] ?? '',
                },
                provider: {
                    kind: 'provider',
                    provider: '',
                },
                harness: {
                    kind: 'harness',
                    harness: 'lixpi',
                },
            }
            this.restructure(() => void (rules[index] = replacements[kind]))
        }
        const move = (offset: number): void => {
            this.restructure(() => {
                const next = index + offset
                rules[index] = rules[next]
                rules[next] = entry
            })
        }

        return this.row(
            [
                this.choice(
                    `Rule ${index + 1} matches by`,
                    priorityKinds,
                    entry.kind,
                    chooseKind,
                ),
                ...this.priorityChoice(entry),
            ],
            [
                this.button(
                    'Move up',
                    () => move(-1),
                    index === 0,
                ),
                this.button(
                    'Move down',
                    () => move(1),
                    index === rules.length - 1,
                ),
                this.button('Remove rule', () => this.restructure(() => void rules.splice(index, 1))),
            ],
        )
    }

    private field(
        label: string,
        value: string,
        onInput: (value: string) => void,
        extra?: Pick<TextInputConfig, 'type' | 'step' | 'onChange' | 'placeholder'>,
    ): HTMLElement {
        const html = this.html
        const input = createTextInput({
            document: this.config.document,
            value,
            onInput,
            ...extra,
        })
        this.controls.push(input)

        return html`
            <label className="model-profile-menu-field">
                <span>${label}</span>
                ${input.element}
            </label>
        `
    }

    private choice<Value extends string>(
        label: string,
        options: SlidingDropdownOption<Value>[],
        selectedValue: Value,
        onChange: (value: Value) => void,
    ): HTMLElement {
        const html = this.html
        const host = html`<div></div>` as HTMLElement
        const dropdown = mountModelProfileDropdown(
            host,
            {
                label,
                options,
                selectedValue,
                onChange,
            },
        )
        this.dropdowns.push(dropdown)
        this.controls.push(dropdown)

        return html`
            <div className="model-profile-menu-field">
                <span>${label}</span>
                ${host}
            </div>
        `
    }

    private button(
        label: string,
        onClick: () => void,
        disabled = false,
    ): HTMLButtonElement {
        const button = createButton({
            document: this.config.document,
            label,
            onClick,
            disabled,
            size: 'x-small',
        })
        this.controls.push(button)

        return button.element
    }

    private rows(rows: HTMLElement[]): HTMLElement {
        const html = this.html

        return html`<div className="model-profile-menu-rows">${rows}</div>`
    }

    private row(
        fields: HTMLElement[],
        actions: HTMLElement[],
    ): HTMLElement {
        const html = this.html

        return html`
            <div className="model-profile-menu-matrix">
                ${fields}
                <div className="model-profile-menu-row-actions model-profile-menu-actions">${actions}</div>
            </div>
        `
    }
}
