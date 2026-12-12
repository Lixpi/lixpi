import {
    afterEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    defaultAgentModelConfigurations,
    type AccountModelProfile,
    type AccountModelProfileResult,
    type AgentModelConfigurationProfile,
} from '@lixpi/constants'
import {
    type UserStateStore,
} from '@lixpi/auth-client'
import { ModelProfileMenu } from './modelProfileMenu.ts'

const dropdowns = vi.hoisted(() => new Map<string, {
    options: Array<{
        value: string
        label: string
    }>
    selectedValue: string
    onChange?: (value: string) => void
}>())

vi.mock('@lixpi/ui-kit/components/sliding-dropdown', () => ({
    createSlidingDropdown: (_svg: unknown, config: {
        ariaLabel: string
        options: Array<{
            value: string
            label: string
        }>
        selectedValue: string
        onChange?: (value: string) => void
    }) => {
        dropdowns.set(config.ariaLabel, config)

        return {
            render: () => {},
            setOpen: () => {},
            destroy: () => void dropdowns.delete(config.ariaLabel),
        }
    },
}))

const first: AccountModelProfile = {
    revision: 4,
    createdAt: 0,
    updatedAt: 0,
    profile: {
        id: 'first',
        name: 'First',
        classes: [{
            id: 'sol',
            label: 'Sol',
            minComplexity: 1,
            maxComplexity: 2,
        }],
        models: [{
            modelId: 'archived-model-id',
            modelClassId: 'sol',
            provider: 'openai',
            harness: 'lixpi',
        }],
        customHarnesses: [{
            runnerId: 'runner',
            profileId: 'enrolled',
            modelId: 'archived-model-id',
            modelClassId: 'sol',
        }],
        priority: [{
            kind: 'model',
            modelId: 'archived-model-id',
        }],
    },
}
const second: AccountModelProfile = {
    ...first,
    revision: 8,
    profile: {
        ...first.profile,
        id: 'second',
        name: 'Second',
    },
}
const pointer = {
    profileId: first.profile.id,
    revision: 21,
}
const selectProfile = (id: string): void => void (dropdowns.get('Model profile for new chats')!.onChange?.(id))
const findInput = (label: string): HTMLInputElement =>
    [...document.querySelectorAll('label')]
        .find(element => element.textContent?.trim() === label)!
        .querySelector('input')!
const typeText = (label: string, value: string): void => {
    const input = findInput(label)
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
}
const click = (label: string): void => void [...document.querySelectorAll('button')].find(button => button.textContent?.trim() === label)!.click()
const status = (): string => document.querySelector('[role="status"]')?.textContent ?? ''

const testMenus: ModelProfileMenu[] = []
afterEach(() => {
    for (const menu of testMenus.splice(0))
        menu.destroy()

    dropdowns.clear()
    document.body.replaceChildren()
})

const setup = (initial?: string) => {
    let selected = initial
    let notify: (state: { data: { userId: string } }) => void
    const user = {
        listModelProfiles: vi.fn(async (_request?: { cursor?: string }) => ({
            profiles: [first, second],
            default: pointer,
            catalogRevision: 4,
            cursor: 'more' as string | undefined,
        })),
        getModelProfile: vi.fn(async (_id: string) => ({
            profile: first,
            default: pointer,
        })),
        updateModelProfile: vi.fn(async (profile: AgentModelConfigurationProfile, revision: number) => ({
            profile: {
                ...first,
                profile,
                revision: revision + 1,
            },
            default: pointer,
        })),
        getAgentOrchestrationOptions: vi.fn(async () => ({
            enrollmentAvailable: true,
            profiles: [],
            tiers: [],
        })),
    }
    const store = {
        subscribe: (callback: typeof notify) => {
            notify = callback
            notify({ data: { userId: 'user' } })

            return () => {}
        },
    } as unknown as UserStateStore
    const menu = new ModelProfileMenu(
        {
            document,
            getSelectedProfileId: () => selected,
            setSelectedProfileId: id => void (selected = id),
            onLayoutChange: () => {},
        },
        user,
        store,
    )
    document.body.append(menu.dom)
    testMenus.push(menu)

    return {
        user,
        menu,
        selected: () => selected,
        setUser: (userId: string) => notify({ data: { userId } }),
    }
}

const open = async (menu: ModelProfileMenu): Promise<void> => {
    menu.open()
    await vi.waitFor(() => expect(dropdowns.has('Model profile for new chats')).toBe(true))
}

describe('composer model profiles', () => {
    it('keeps a draft while switching saved profiles and saves only to its record revision', async () => {
        const {
            menu,
            user,
            selected,
        } = setup()
        await open(menu)
        expect(selected()).toBeUndefined()

        selectProfile('first')
        expect(selected()).toBe('first')
        expect(dropdowns.get('Model')?.options).toContainEqual({
            label: 'archived-model-id',
            value: 'archived-model-id',
        })
        const modelId = defaultAgentModelConfigurations().profiles[0].models[0].modelId
        dropdowns.get('Model')!.onChange?.(modelId)
        typeText('Class name', 'Deep reasoning')
        selectProfile('second')
        expect(findInput('Class name').value).toBe('Sol')
        selectProfile('first')
        expect(findInput('Class name').value).toBe('Deep reasoning')
        expect(user.updateModelProfile).not.toHaveBeenCalled()

        click('Save profile')
        await vi.waitFor(() => expect(user.updateModelProfile).toHaveBeenCalledWith(
            {
                ...first.profile,
                classes: [{
                    ...first.profile.classes[0],
                    label: 'Deep reasoning',
                }],
                models: [{
                    ...first.profile.models[0],
                    modelId,
                }],
            },
            first.revision,
        ))
        await vi.waitFor(() => expect(status()).toBe('Profile saved.'))
    })

    it('preserves stale edits until the user explicitly discards and reloads them', async () => {
        const {
            menu,
            user,
        } = setup()
        const next = {
            ...first,
            revision: first.revision + 1,
            profile: {
                ...first.profile,
                name: 'Changed elsewhere',
            },
        }
        user.updateModelProfile.mockRejectedValueOnce(new Error('ACCOUNT_MODEL_PROFILE_STALE'))
        user.getModelProfile.mockResolvedValueOnce({
            default: pointer,
            profile: next,
        })
        await open(menu)
        selectProfile('first')
        typeText('Profile name', 'Local draft')

        click('Save profile')
        await vi.waitFor(() => expect(status()).toContain('changed in another window'))
        expect(findInput('Profile name').value).toBe('Local draft')

        click('Discard edits and reload')
        await vi.waitFor(() => expect(findInput('Profile name').value).toBe('Changed elsewhere'))
        expect(user.getModelProfile).toHaveBeenCalledWith('first')
    })

    it('reloads an invalid profile cursor while keeping edits and explicit selection', async () => {
        const {
            menu,
            user,
            selected,
        } = setup()
        await open(menu)
        selectProfile('first')
        typeText('Profile name', 'Draft name')
        user.listModelProfiles
            .mockRejectedValueOnce(new Error('ACCOUNT_MODEL_PROFILE_CURSOR_INVALID'))
            .mockResolvedValueOnce({
                profiles: [second],
                default: {
                    profileId: 'second',
                    revision: 22,
                },
                catalogRevision: 5,
                cursor: undefined,
            })
        user.getModelProfile.mockRejectedValueOnce(new Error('ACCOUNT_MODEL_PROFILE_NOT_FOUND'))

        click('Load more profiles')
        await vi.waitFor(() => expect(status()).toContain('deleted in another window'))
        expect(selected()).toBe('first')
        expect(findInput('Profile name').value).toBe('Draft name')
        expect(user.listModelProfiles.mock.calls[1]).toEqual([{ cursor: 'more' }])
        expect(user.listModelProfiles.mock.calls[2]).toEqual([])
    })

    it('ignores a pending save reply after the signed-in account changes', async () => {
        const {
            menu,
            user,
            selected,
            setUser,
        } = setup()
        let finish!: (result: AccountModelProfileResult) => void
        user.updateModelProfile.mockImplementationOnce(async () => await new Promise(resolve => void (finish = resolve)))
        await open(menu)
        selectProfile('first')
        typeText('Profile name', 'Previous account draft')
        click('Save profile')
        await vi.waitFor(() => expect(user.updateModelProfile).toHaveBeenCalledOnce())

        setUser('another-user')
        user.listModelProfiles.mockResolvedValueOnce({
            profiles: [second],
            default: {
                profileId: 'second',
                revision: 1,
            },
            catalogRevision: 1,
            cursor: undefined,
        })
        await open(menu)
        finish({
            default: pointer,
            profile: first,
        })
        await Promise.resolve()
        expect(selected()).toBeUndefined()
        expect(dropdowns.get('Model profile for new chats')?.options.map(option => option.value)).toEqual(['', 'second'])
        expect(status()).toBe('')
    })
})
