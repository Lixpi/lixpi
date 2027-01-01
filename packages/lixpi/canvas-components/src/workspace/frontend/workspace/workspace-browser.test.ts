// @vitest-environment happy-dom
import {
    afterEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    type WorkspaceArtifact,
    type WorkspaceArtifactRequest,
} from '@lixpi/constants'
import { WorkspaceBrowser } from './workspace-browser.ts'
import { type WorkspaceCanvasHost } from './workspace-canvas-host.ts'
import { type WorkspaceConversationController } from './workspace-conversation-controller.ts'
import { type WorkspaceConversationLayout } from './workspace-conversation-layout.ts'

const first: WorkspaceArtifact = {
    id: 'canvas',
    kind: 'canvas',
    title: 'Training',
    createdAt: 1,
    updatedAt: 1,
    conversationAssetId: 'one',
}
const notes: WorkspaceArtifact = {
    ...first,
    kind: 'document',
    id: 'notes',
    title: 'Notes',
    conversationAssetId: 'two',
}
const fixtures: WorkspaceBrowser[] = []

const setup = () => {
    const root = document.createElement('div')
    const cards = document.createElement('div')
    const panel = document.createElement('div')
    document.body.append(root, cards, panel)
    let active: WorkspaceArtifact | null = null
    let rows = [first, notes]
    const artifacts = vi.fn(async (request: WorkspaceArtifactRequest) => {
        if (request.action === 'delete')
            rows = rows.filter(item => item.id !== request.id)

        return { artifacts: rows }
    })
    const openArtifact = vi.fn(async (_: string, row: WorkspaceArtifact | null) => {
        active = row
        browser.sync()
    })
    const destroy = vi.fn()
    const mountAsset = vi.fn(() => ({ destroy }))
    const host = {
        workspace: {
            artifacts,
            openArtifact,
            activeArtifact: () => active,
        },
        assets: {
            read: () => ({ organizationId: 'org' }),
            readDocument: () => ({
                doc: { type: 'doc' },
                version: 7,
            }),
        },
        editors: { mountAsset },
    } as unknown as WorkspaceCanvasHost
    let notify = () => {}
    const controller = {
        workspaceId: 'workspace',
        current: { conversationAssetId: 'one' },
        conversations: [{
            conversationAssetId: 'one',
            title: 'A chat',
        }],
        isUnread: () => false,
        refreshList: vi.fn(),
        onChange: (listener: () => void) => {
            notify = listener

            return vi.fn()
        },
        select: vi.fn(),
        create: vi.fn(),
    }
    const setArtifactOpen = vi.fn()
    const createCanvasDocument = vi.fn(async (_title: string) => {})
    const browser = new WorkspaceBrowser(
        root,
        host,
        controller as unknown as WorkspaceConversationController,
        cards,
        { setArtifactOpen } as unknown as WorkspaceConversationLayout,
        createCanvasDocument,
    )
    fixtures.push(browser)
    const press = (name: string) => {
        const button = [...panel.querySelectorAll('button')].find(item => item.getAttribute('aria-label') === name || item.textContent?.trim() === name)
        expect(button).toBeDefined()
        button!.click()
    }

    return {
        browser,
        showCatalog: () => browser.mount(panel, 'artifacts'),
        root,
        panel,
        cards,
        controller,
        artifacts,
        createCanvasDocument,
        openArtifact,
        press,
        mountAsset,
        setArtifactOpen,
        destroy,
        notify,
    }
}

afterEach(() => {
    for (const browser of fixtures.splice(0))
        browser.destroy()

    document.body.replaceChildren()
})

describe('Workspace browser', () => {
    it('shows creations only in their conversation and waits for a click to open them', async () => {
        const f = setup()
        await vi.waitFor(() => expect(f.cards.textContent).toBe('Canvas · Training'))
        expect(f.openArtifact).not.toHaveBeenCalled()
        f.controller.current.conversationAssetId = 'two'
        f.notify()
        expect(f.cards.textContent).toBe('Document · Notes')
        f.cards.querySelector('button')!.click()
        expect(f.mountAsset).toHaveBeenCalledWith(expect.objectContaining({
            authority: expect.objectContaining({
                assetId: notes.id,
                baseVersion: 7,
                workspaceId: 'workspace',
            }),
        }))
        expect(f.root.dataset.artifactKind).toBe('document')
        f.browser.close()
        expect(f.destroy).toHaveBeenCalledOnce()
        expect(f.setArtifactOpen).toHaveBeenLastCalledWith(false)
    })

    it('reuses tabs and keeps the catalog mounted when switching to Chat or closing tabs', async () => {
        const f = setup()
        f.showCatalog()
        const catalog = f.panel.firstElementChild
        const tabs = () => [...f.root.querySelectorAll<SVGElement>('[role="tab"]')]
        const titles = () => tabs().map(tab => tab.getAttribute('aria-label'))
        const active = () => tabs().find(tab => tab.getAttribute('aria-selected') === 'true')?.getAttribute('aria-label')
        await vi.waitFor(() => expect(f.panel.textContent).toContain('Training'))
        f.press('Training')
        await vi.waitFor(() => expect(active()).toBe('Training'))
        await vi.waitFor(() => expect(f.root.dataset.artifactKind).toBe('canvas'))
        tabs()[0].dispatchEvent(new MouseEvent('click'))
        await vi.waitFor(() => expect(active()).toBe('Chat'))
        expect(f.panel.firstElementChild).toBe(catalog)
        f.press('Training')
        await vi.waitFor(() => expect(active()).toBe('Training'))
        expect(titles()).toEqual(['Chat', 'Training'])
        await vi.waitFor(() => expect(f.root.dataset.artifactKind).toBe('canvas'))
        tabs()[0].dispatchEvent(new MouseEvent('click'))
        await vi.waitFor(() => expect(active()).toBe('Chat'))
        expect(f.panel.firstElementChild).toBe(catalog)
        f.press('Notes')
        await vi.waitFor(() => expect(active()).toBe('Notes'))
        expect(titles()).toEqual(['Chat', 'Training', 'Notes'])
        await vi.waitFor(() => expect(f.root.dataset.artifactKind).toBe('document'))
        tabs()[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }))
        await vi.waitFor(() => expect(active()).toBe('Training'))
        await vi.waitFor(() => expect(f.destroy).toHaveBeenCalledOnce())
        f.root.querySelector<SVGElement>('[aria-label="Close Training"]')!.dispatchEvent(new MouseEvent('click'))
        await vi.waitFor(() => expect(titles()).toEqual(['Chat', 'Notes']))
        expect(active()).toBe('Notes')
        tabs()[1].dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Delete',
            bubbles: true,
        }))
        await vi.waitFor(() => expect(titles()).toEqual([]))
        expect(f.root.dataset.artifactKind).toBeUndefined()
        expect(f.panel.textContent).toContain('Notes')
        expect(f.root.querySelector<HTMLElement>('.workspace-tabs')!.hidden).toBe(true)
        expect(f.artifacts.mock.calls.every(([request]) => request.action === 'list')).toBe(true)
    })

    it('keeps the catalog beside the active canvas or document and respects a manual close', async () => {
        const f = setup()
        const hide = f.showCatalog()
        await vi.waitFor(() => expect(f.panel.textContent).toContain('Training'))
        const catalog = f.panel.firstElementChild
        f.press('Training')
        await vi.waitFor(() => expect(f.root.dataset.artifactKind).toBe('canvas'))
        expect(f.panel.firstElementChild).toBe(catalog)
        expect(f.panel.querySelector('[aria-current="true"]')?.textContent).toContain('Training')
        expect(f.setArtifactOpen).toHaveBeenLastCalledWith(true)
        f.press('Notes')
        await vi.waitFor(() => expect(f.root.dataset.artifactKind).toBe('document'))
        expect(f.panel.firstElementChild).toBe(catalog)
        expect(f.panel.querySelector('[aria-current="true"]')?.textContent).toContain('Notes')
        expect(f.setArtifactOpen).toHaveBeenLastCalledWith(true)
        hide()
        expect(f.root.dataset.artifactKind).toBe('document')
        expect(f.destroy).not.toHaveBeenCalled()
        f.browser.close()
        await vi.waitFor(() => expect(f.root.dataset.artifactKind).toBeUndefined())
        expect(f.panel.childElementCount).toBe(0)
    })

    it('keeps chat and the catalog visible if opening a tab fails', async () => {
        const f = setup()
        f.showCatalog()
        await vi.waitFor(() => expect(f.panel.textContent).toContain('Training'))
        f.openArtifact.mockRejectedValueOnce(new Error('Unavailable'))
        f.press('Training')
        expect(f.root.dataset.tabLoading).toBe('true')
        await vi.waitFor(() => expect(f.panel.textContent).toContain('Could not open “Training”'))
        expect(f.root.dataset.tabLoading).toBeUndefined()
        expect(f.root.querySelector('[role="tab"]')).toBeNull()
        expect(f.setArtifactOpen).toHaveBeenLastCalledWith(false)
    })

    it('keeps loading a canvas when the panel is reopened or switched to AI Threads', async () => {
        const f = setup()
        const hide = f.showCatalog()
        await vi.waitFor(() => expect(f.panel.textContent).toContain('Training'))
        const loading = Promise.withResolvers<void>()
        const open = f.openArtifact.getMockImplementation()!
        f.openArtifact.mockImplementationOnce(async (workspaceId, row) => {
            await loading.promise
            await open(workspaceId, row)
        })
        f.press('Training')
        expect(f.root.dataset.tabLoading).toBe('true')
        expect(f.root.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute('aria-label')).toBe('Training')
        hide()
        f.browser.mount(f.panel, 'aiThreads')
        loading.resolve()
        await vi.waitFor(() => expect(f.root.dataset.tabLoading).toBeUndefined())
        expect(f.openArtifact).toHaveBeenCalledExactlyOnceWith('workspace', first)
        expect(f.setArtifactOpen).toHaveBeenLastCalledWith(true)
        expect(f.panel.textContent).toContain('A chat')
    })

    it.each(['A chat', 'Start a conversation'])('shows Chat and keeps AI Threads open when selecting %s from a document', async action => {
        const f = setup()
        const hide = f.showCatalog()
        await vi.waitFor(() => expect(f.panel.textContent).toContain('Notes'))
        f.press('Notes')
        await vi.waitFor(() => expect(f.root.dataset.artifactKind).toBe('document'))
        hide()
        f.browser.mount(f.panel, 'aiThreads')
        const threads = f.panel.firstElementChild
        expect(f.destroy).not.toHaveBeenCalled()
        expect(f.root.dataset.artifactKind).toBe('document')
        f.press(action)
        await vi.waitFor(() => expect(action === 'A chat' ? f.controller.select : f.controller.create).toHaveBeenCalledOnce())
        expect(f.openArtifact).toHaveBeenLastCalledWith('workspace', null)
        expect(f.setArtifactOpen).toHaveBeenLastCalledWith(false)
        expect(f.destroy).toHaveBeenCalledOnce()
        expect(f.panel.firstElementChild).toBe(threads)
        expect(f.panel.textContent).toContain('A chat')
        expect(f.root.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute('aria-label')).toBe('Chat')
    })

    it('opens the chosen canvas before creating a contained document', async () => {
        const f = setup()
        f.showCatalog()
        await vi.waitFor(() => expect(f.panel.textContent).toContain('Training'))
        f.press('New document')
        const location = f.panel.querySelector('select')!
        expect(location.value).toBe('')
        location.value = first.id
        f.panel.querySelector<HTMLInputElement>('input[type="text"]')!.value = 'Run notes'
        f.press('Create')
        await vi.waitFor(() => expect(f.createCanvasDocument).toHaveBeenCalledExactlyOnceWith('Run notes'))
        expect(f.panel.textContent).toContain('Training')
        expect(f.openArtifact).toHaveBeenCalledWith('workspace', first)
        expect(f.artifacts.mock.calls.every(([request]) => request.action === 'list')).toBe(true)
    })

    it('selects chats independently from artifacts and confirms a destructive action in the panel', async () => {
        const f = setup()
        const release = f.browser.mount(f.panel, 'aiThreads')
        f.press('A chat')
        expect(f.controller.select).toHaveBeenCalledWith('one')
        expect(f.openArtifact).not.toHaveBeenCalled()
        release()
        f.browser.mount(f.panel, 'artifacts')
        await vi.waitFor(() => expect(f.panel.textContent).toContain('Training'))
        f.press('Actions for Training')
        f.press('Delete')
        expect(f.panel.textContent).toContain('documents inside')
        f.press('Cancel')
        expect(f.artifacts.mock.calls.every(([request]) => request.action === 'list')).toBe(true)
        f.press('Actions for Training')
        f.press('Delete')
        f.press('Delete permanently')
        expect(f.artifacts).toHaveBeenLastCalledWith({
            workspaceId: 'workspace',
            kind: 'canvas',
            id: first.id,
            action: 'delete',
            confirmed: true,
        })
        await vi.waitFor(() => expect(f.panel.textContent).not.toContain('Training'))
        expect(f.panel.textContent).toContain('Notes')
    })
})
