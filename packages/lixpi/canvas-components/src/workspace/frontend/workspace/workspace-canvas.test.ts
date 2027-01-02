// @vitest-environment happy-dom
import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    LoadingStatus,
    createConversationSettings,
    type ConversationSnapshot,
    type CanvasState,
    type WorkspaceAgentConfigurationState,
    type WorkspaceArtifact,
} from '@lixpi/constants'
import {
    type EngineMedia,
    type ImageLease,
} from '@lixpi/canvas-engine/frontend/media'
import {
    type CanvasRendererOptions,
    type ResourceHandle,
    type ResourceKind,
} from '@lixpi/canvas-engine/frontend/rendering'
import {
    LixpiWorkspaceCanvas,
    type WorkspaceCanvasOptions,
} from './workspace-canvas.ts'
import {
    type WorkspaceCanvasHost,
} from './workspace-canvas-host.ts'
import { WorkspaceAgentsCanvas } from './workspace-agents-canvas.ts'
import { WorkspaceCanvasPages, workspaceAgentsPage } from './workspace-canvas-pages.ts'
import { createLixpiCanvasSettings } from '../settings/index.ts'

const renderers = vi.hoisted(() => [] as any[])
vi.mock('@lixpi/canvas-engine/frontend/rendering', async importOriginal => {
    const actual = await importOriginal<typeof import('@lixpi/canvas-engine/frontend/rendering')>()
    class Renderer {
        readonly owner = Symbol()
        private id = 0
        scopes: AbortController[] = []
        ready = Promise.resolve(true)
        imageRequests: Array<{
            request: Parameters<EngineMedia['acquireImage']>[0]
            resolve: (lease: ImageLease) => void
        }> = []
        handle = <Kind extends ResourceKind>(kind: Kind): ResourceHandle<Kind> => ({
            kind,
            id: String(++this.id),
            owner: this.owner,
        })
        resources = {
            createGroup: vi.fn(() => this.handle('group')),
            createTexture: vi.fn(() => this.handle('texture')),
            createPath: vi.fn(() => this.handle('path')),
            createMesh: vi.fn(() => this.handle('mesh')),
            updateGroup: vi.fn(),
            updateTexture: vi.fn(),
            updatePath: vi.fn(),
            updateMesh: vi.fn(),
            setPaint: vi.fn(),
            setMask: vi.fn(),
            setVisible: vi.fn(),
            release: vi.fn(),
        }
        layers = {
            media: this.handle('layer'),
            connectors: this.handle('layer'),
            foreground: this.handle('layer'),
        }
        constructor(private options: CanvasRendererOptions) {
            renderers.push(this)
        }
        createScope() {
            const controller = new AbortController()
            this.scopes.push(controller)

            return {
                signal: controller.signal,
                resources: this.resources,
                layers: this.layers,
                media: {
                    acquireImage: vi.fn((request: Parameters<EngineMedia['acquireImage']>[0]) => new Promise<ImageLease>(resolve => this.imageRequests.push({
                        request,
                        resolve,
                    }))),
                    acquirePlayback: async (request: Parameters<EngineMedia['acquirePlayback']>[0]) => this.options.mediaResolver!.resolve(request.media, request.renditionId, request.signal),
                },
                invalidate: vi.fn(),
                requestFrame: vi.fn(() => vi.fn()),
                destroy: () => controller.abort(),
            }
        }
        setViewport = vi.fn()
        resize = vi.fn()
        invalidate = vi.fn()
        renderNow = vi.fn()
        destroy() {
            for (const scope of this.scopes) scope.abort()
        }
    }

    return {
        ...actual,
        CanvasRenderer: Renderer,
    }
})

vi.mock('@lixpi/canvas-components/effects/glass', async importOriginal => {
    const actual = await importOriginal<typeof import('@lixpi/canvas-components/effects/glass')>()
    class Material {
        bake() {
            return {
                kind: 'pixels',
                size: {
                    width: 1,
                    height: 1,
                },
                rgba: new Uint8Array(4),
            }
        }
    }

    return {
        ...actual,
        TravelingSnakeGlassMaterial: Material,
        ClosedGlassStripMaterial: Material,
    }
})

vi.mock('@lixpi/canvas-components/workspace/loading', async importOriginal => ({
    ...await importOriginal<typeof import('@lixpi/canvas-components/workspace/loading')>(),
    createWorkspaceLoadingOutline: () => ({
        setVisible: vi.fn(),
        setErrorMessage: vi.fn(),
        destroy: vi.fn(),
    }),
    createWorkspaceLoadingLayer: () => ({
        acquire: () => ({ destroy: vi.fn() }),
        contain: () => vi.fn(),
        destroy: vi.fn(),
    }),
}))

const libraryMounts = vi.hoisted(() => [] as {
    options: any
    instance: any
}[])
vi.mock('@lixpi/canvas-components/workspace/library', async importOriginal => {
    const actual = await importOriginal<typeof import('@lixpi/canvas-components/workspace/library')>()
    const create = (options: any) => {
        const rootEl = document.createElement('div')
        const instance = {
            rootEl,
            element: rootEl,
            load: vi.fn(async () => {}),
            mountInto: (host: HTMLElement) => host.append(rootEl),
            unmount: () => rootEl.remove(),
            destroy: vi.fn(() => rootEl.remove()),
        }
        libraryMounts.push({
            options,
            instance,
        })

        return instance
    }

    return {
        ...actual,
        createMediaLibraryPanel: create,
        createArtifactLibraryPanel: create,
        createCapabilityLibraryPanel: create,
    }
})

const owners: LixpiWorkspaceCanvas[] = []
const state = (): CanvasState => {
    return {
        nodes: [],
        edges: [],
        viewport: {
            x: 0,
            y: 0,
            zoom: 1,
        },
    }
}
const fixture = (overrides: Partial<WorkspaceCanvasHost> = {}, optionOverrides: Partial<WorkspaceCanvasOptions> = {}, configure?: (host: WorkspaceCanvasHost) => void) => {
    const paneEl = document.createElement('div')
    const viewportEl = document.createElement('div')
    paneEl.append(viewportEl)
    const workspaceRoot = document.createElement('div')
    workspaceRoot.append(paneEl)
    document.body.append(workspaceRoot)
    const settings = {
        ...createLixpiCanvasSettings(),
        aiChatThread: {
            styles: {
                nodeBorder: '',
                nodeBoxShadow: '',
                panelSectionDividerBorder: '',
            },
            contextPreview: { styles: {} },
            panelSwitch: {
                height: 36,
                transitionDurationMs: 0,
                transitionMinDurationMs: 0,
                transitionDistanceSpeedupFactor: 1,
            },
        },
        rightSidePanel: {
            defaultDimensions: { width: 494 },
            dimensions: {
                minWidth: 320,
                maxPaneMargin: 64,
            },
            layout: { contentInset: 10 },
            resizeHandle: {
                offset: 0,
                grabWidth: 20,
            },
            toggle: {
                openAriaLabel: 'Close',
                closedAriaLabel: 'Open',
            },
            animation: { durationMs: 0 },
            overlay: { enabled: false },
            drag: { enabled: false },
        },
        videoControls: {},
        helpTooltip: { interactiveHideDelayMs: 0 },
        dropdown: { styles: { popoverBoxShadow: '' } },
        aiPromptInput: {
            useShiftingGradientBackground: false,
            useGlassBorder: false,
        },
        gradient: { styles: { shiftingColors: [] } },
    } as WorkspaceCanvasHost['settings']
    settings.canvasControls.glassBorder.enabled = false
    let command: ((workspaceId?: string) => void) | undefined
    const releaseCommand = vi.fn()
    const assetCallbacks: Function[] = []
    const modelCallbacks: Function[] = []
    const workspaceCallbacks: Function[] = []
    const releases = [vi.fn(), vi.fn(), vi.fn()]
    const editorDispose = vi.fn()
    const host = {
        createId: () => crypto.randomUUID(),
        settings,
        openExternalUrl: vi.fn(),
        onOpenCapabilityLibrary: callback => {
            command = callback

            return releaseCommand
        },
        editors: {
            createPrompt: integration => request => {
                if (integration.composerActions)
                    request.host.append(integration.composerActions)

                return {
                    readContent: vi.fn(() => null),
                    emptyContent: vi.fn(() => null),
                    applyModelPreferences: vi.fn(),
                    insertCapabilityReference: vi.fn(),
                    focus: vi.fn(),
                    restoreContent: vi.fn(),
                    destroy: editorDispose,
                }
            },
            createConversation: vi.fn(),
            mountAsset: vi.fn(),
            mountDocument: vi.fn(),
            mountCapability: vi.fn(),
            mountHistory: vi.fn(),
        },
        assets: {
            read: () => undefined,
            upsert: vi.fn(),
            readDocument: () => undefined,
            subscribe: callback => {
                assetCallbacks.push(callback)
                callback({ items: new Map() })

                return releases[0]
            },
            get: vi.fn(),
            refresh: vi.fn(),
            loadWorkspaceAssets: vi.fn(async () => []),
            ensureAssetsLoaded: vi.fn(async () => []),
            create: vi.fn(),
            updateMetadata: vi.fn(),
            changeScope: vi.fn(),
            attestSubjectIdentity: vi.fn(),
            reviewGeneratedOutput: vi.fn(),
            list: vi.fn(async () => ({ items: [] })),
            resumeDocument: vi.fn(),
            detach: vi.fn(),
        },
        generation: {
            connect: vi.fn(),
            fetchConversation: vi.fn(),
            subscribe: vi.fn(() => () => {}),
            replay: vi.fn(),
            get: vi.fn(),
            cancel: vi.fn(),
            resolveReference: vi.fn(),
            startVerification: vi.fn(),
            stopConversation: vi.fn(),
            describeMedia: vi.fn(),
        },
        conversations: {
            create: vi.fn(),
            list: vi.fn(async () => ({ conversations: [] })),
            get: vi.fn(),
            submit: vi.fn(),
            settings: vi.fn(),
            stop: vi.fn(),
            queue: vi.fn(),
            replay: vi.fn(async () => ({
                events: [],
                hasMore: false,
                snapshotRequired: false,
                eventSeq: 0,
            })),
            subscribe: vi.fn(() => () => {}),
        },
        workspace: {
            organizationId: () => 'org',
            userId: () => 'user',
            loadingStatus: () => LoadingStatus.success,
            reload: vi.fn(),
            subscribe: callback => {
                workspaceCallbacks.push(callback)
                callback({ loadingStatus: LoadingStatus.success })

                return releases[2]
            },
        },
        models: {
            read: () => [],
            modelIcon: () => null,
            providerIcon: () => null,
            createBadge: () => null,
            styleBadge: vi.fn(),
            subscribe: callback => {
                modelCallbacks.push(callback)
                callback()

                return releases[1]
            },
        },
        capabilities: {
            frontend: {
                get: vi.fn(),
                require: vi.fn(),
            },
            shared: {
                get: vi.fn(),
                require: vi.fn(),
            },
            ensureStyles: vi.fn(),
            catalog: vi.fn(() => ({
                list: async () => [],
                get: vi.fn(),
                invalidate: vi.fn(),
            })),
            promptCatalog: vi.fn(() => ({
                getModule: vi.fn(),
                search: vi.fn(),
            })),
        },
        media: {
            sources: {
                getAsset: () => undefined,
                resolveAssetRendition: vi.fn(),
                resolveTransientSource: vi.fn(),
            },
            renditionPath: vi.fn(),
            prepareRenditionUrls: vi.fn(),
            download: vi.fn(),
            uploadReplacement: vi.fn(),
        },
        contextEnvironment: sources => ({
            ...sources,
            extractDocumentText: () => '',
            getAssetRenditionPath: () => '',
            prepareAuthorizedRenditionUrl: vi.fn(),
        }),
        extractText: () => '',
        traceDetail: () => ({}),
        storage: {
            getItem: () => null,
            setItem: vi.fn(),
        },
        debugEnabled: () => false,
        ...overrides,
    } as WorkspaceCanvasHost
    const options: WorkspaceCanvasOptions = {
        paneEl,
        viewportEl,
        workspaceId: 'first',
        canvasState: state(),
        documents: [],
        aiChatThreads: [],
        ...optionOverrides,
    }
    configure?.(host)
    const owner = new LixpiWorkspaceCanvas(options, host)
    owners.push(owner)

    return {
        owner,
        host,
        options,
        paneEl,
        viewportEl,
        command: (workspaceId?: string) => command?.(workspaceId),
        releaseCommand,
        releases,
        assetCallbacks,
        modelCallbacks,
        workspaceCallbacks,
        editorDispose,
    }
}

beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal(
        'ResizeObserver',
        class {
            observe() {}
            disconnect() {}
        },
    )
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
})
afterEach(() => {
    for (const owner of owners.splice(0)) owner.destroy()

    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
    document.body.replaceChildren()
    renderers.length = 0
    libraryMounts.length = 0
})

describe('LixpiWorkspaceCanvas composition', () => {
    it('keeps the docked catalog and its scroll position when the canvas scene changes', async () => {
        const canvas: WorkspaceArtifact = {
            kind: 'canvas',
            id: 'training',
            title: 'Training',
            createdAt: 1,
            updatedAt: 1,
        }
        const canvasState: CanvasState = {
            ...state(),
            aiChatPanel: {
                isOpen: true,
                topLevelMode: 'artifacts',
                contextChips: [],
            },
        }
        let active: WorkspaceArtifact | null = null
        const f = fixture({}, { canvasState }, host => {
            host.workspace.artifacts = async () => ({ artifacts: [canvas] })
            host.workspace.activeArtifact = () => active
            host.workspace.openArtifact = async (_workspaceId, item) => {
                active = item
                f.owner.render(canvasState, [], [], 'first')
            }
        })
        await vi.advanceTimersByTimeAsync(1)
        const root = f.paneEl.parentElement!
        const list = root.querySelector<HTMLElement>('.workspace-browser-list')!
        const row = list.querySelector<HTMLButtonElement>('.workspace-browser-open')!
        list.scrollTop = 100
        row.click()
        await vi.advanceTimersByTimeAsync(1)
        expect(root.dataset.artifactKind).toBe('canvas')
        expect(root.dataset.artifactOpen).toBe('true')
        expect(f.owner.getCanvasState()?.aiChatPanel?.isOpen).toBe(true)
        expect(root.querySelector('.workspace-browser-list')).toBe(list)
        expect(list.scrollTop).toBe(100)
        expect(row.getAttribute('aria-current')).toBe('true')
    })

    it('switches prompt drafts through the workspace callback when the picker changes conversation', async () => {
        const stored = new Map<string, string>()
        const snapshot = (conversationAssetId: string): ConversationSnapshot => ({
            protocolVersion: 1,
            workspaceId: 'first',
            conversationAssetId,
            title: conversationAssetId,
            settings: createConversationSettings(),
            settingsRevision: 0,
            queueRevision: 0,
            queuePaused: false,
            queuedTurns: [],
            messages: [],
            documentRevision: 0,
            eventSeq: 0,
            createdAt: 1,
            updatedAt: 1,
        })
        const emptyPromptDocument = {
            type: 'doc',
            content: [{
                type: 'aiPromptInput',
                content: [{ type: 'paragraph' }],
            }],
        }
        let promptDocument: object = structuredClone(emptyPromptDocument)
        const promptText = (): string => JSON.stringify(promptDocument).includes('Unsent pipeline draft')
            ? 'Unsent pipeline draft'
            : ''
        const restoreContent = vi.fn(content => void (promptDocument = content))
        const f = fixture({}, {}, host => {
            host.storage = {
                getItem: key => stored.get(key) ?? null,
                setItem: (key, value) => void stored.set(key, value),
            }
            host.editors.createPrompt = () => request => {
                return {
                    readContent: () => promptDocument,
                    emptyContent: () => structuredClone(emptyPromptDocument),
                    applyModelPreferences: vi.fn(),
                    insertCapabilityReference: vi.fn(),
                    focus: vi.fn(),
                    restoreContent,
                    destroy: vi.fn(),
                }
            }
            host.conversations = {
                create: async () => snapshot('blue-hold'),
                list: async () => ({ conversations: [snapshot('hi')] }),
                get: async request => snapshot(request.conversationAssetId),
                submit: vi.fn(),
                settings: vi.fn(),
                stop: vi.fn(),
                queue: vi.fn(),
                replay: async () => ({
                    events: [],
                    hasMore: false,
                    snapshotRequired: false,
                    eventSeq: 0,
                }),
                subscribe: () => () => {},
            }
        })
        await vi.advanceTimersByTimeAsync(1)
        f.owner.render(state(), [], [])
        const panel = f.paneEl.parentElement!.querySelector('.workspace-conversation-panel')!
        const create = panel.querySelector<HTMLButtonElement>('[aria-label="New conversation"]')!
        create.click()
        await vi.advanceTimersByTimeAsync(1)
        promptDocument = {
            type: 'doc',
            content: [{
                type: 'aiPromptInput',
                content: [{
                    type: 'paragraph',
                    content: [{
                        type: 'text',
                        text: 'Unsent pipeline draft',
                    }],
                }],
            }],
        }
        const picker = panel.querySelector<HTMLSelectElement>('[aria-label="Conversation history"]')!
        picker.value = 'hi'
        picker.dispatchEvent(new Event('change'))
        await vi.advanceTimersByTimeAsync(1)
        expect(picker.disabled).toBe(false)
        expect(promptText()).toBe('')
        picker.value = 'blue-hold'
        picker.dispatchEvent(new Event('change'))
        await vi.advanceTimersByTimeAsync(1)
        expect(promptText()).toBe('Unsent pipeline draft')
    })

    it('sends a greeting through the conversation protocol without media preflight or chat-level routing', async () => {
        let send!: (data: import('../../shared/composer/canvas-conversation-content.ts').AiPromptComposerSubmitData) => void | Promise<void>
        const snapshot: ConversationSnapshot = {
            protocolVersion: 1,
            workspaceId: 'first',
            conversationAssetId: 'conversation',
            title: 'Conversation',
            settings: createConversationSettings(),
            settingsRevision: 1,
            queueRevision: 1,
            queuePaused: false,
            queuedTurns: [],
            messages: [],
            documentRevision: 0,
            eventSeq: 0,
            createdAt: 1,
            updatedAt: 1,
        }
        const submit = vi.fn(async request => {
            snapshot.messages = [{
                messageId: 'user-message',
                turnId: 'turn',
                role: 'user',
                text: 'hi',
                complete: true,
                createdAt: 1,
            }, {
                messageId: 'response',
                turnId: 'turn',
                role: 'assistant',
                text: 'Hello',
                complete: true,
                createdAt: 1,
            }]
            snapshot.documentRevision = 1
            snapshot.eventSeq = 1

            return {
                status: 'accepted' as const,
                clientMessageId: request.clientMessageId,
                turnId: 'turn',
                commandSeq: 1,
                eventSeq: 1,
                documentRevision: 1,
                projectionPending: false,
            }
        })
        const f = fixture({}, {}, host => {
            host.generation.fetchConversation = vi.fn(async () => ({
                threadId: 'conversation',
                assetId: 'conversation',
                organizationId: 'organization',
                workspaceId: 'first',
                content: {
                    type: 'doc',
                    content: [],
                },
                proseMirrorVersion: 1,
                revision: 1,
                title: 'Conversation',
                status: 'idle',
                createdAt: 1,
                updatedAt: 1,
                aiModel: '',
            }))
            host.editors.createConversation = vi.fn(() => vi.fn(() => ({
                activate: vi.fn(),
                readContent: vi.fn(),
                submitPersisted: vi.fn(),
                destroy: vi.fn(),
            })))
            host.editors.createPrompt = () => request => { send = request.onSubmit

            return {
                readContent: vi.fn(() => null),
                emptyContent: vi.fn(() => null),
                applyModelPreferences: vi.fn(),
                insertCapabilityReference: vi.fn(),
                focus: vi.fn(),
                restoreContent: vi.fn(),
                destroy: vi.fn(),
            } }
            host.conversations = {
                create: vi.fn(async () => structuredClone(snapshot)),
                list: async () => ({ conversations: [] }),
                get: async () => structuredClone(snapshot),
                submit,
                settings: async request => { snapshot.settings = {
                    ...snapshot.settings,
                    ...request.patch,
                }; snapshot.settingsRevision++

                return structuredClone(snapshot) },
                stop: vi.fn(),
                queue: vi.fn(),
                replay: async () => ({
                    events: [],
                    eventSeq: snapshot.eventSeq,
                    hasMore: false,
                    snapshotRequired: false,
                }),
                subscribe: () => () => {},
            }
        })
        await Promise.resolve()
        const before = structuredClone(f.owner.getCanvasState())
        await send({
            modelProfileId: 'obsolete-chat-profile',
            contentJSON: [{
                type: 'paragraph',
                content: [{
                    type: 'text',
                    text: 'hi',
                }],
            }],
            mediaGenerationMode: 'image',
            aiReasoningModels: ['test:reasoning'],
            useMultipleReasoningModels: false,
            useMultipleImageModels: false,
            useMultipleVideoModels: false,
            imageOptions: {
                aiImageModels: ['test:image'],
                imageGenerationSize: 'auto',
            },
            capabilityInputs: {},
        })
        expect(submit).toHaveBeenCalledOnce()
        const createRequest = vi.mocked(f.host.conversations.create).mock.calls[0][0]
        expect(createRequest).not.toHaveProperty('modelProfileId')
        expect(f.host.assets.create).not.toHaveBeenCalled()
        expect(f.owner.getCanvasState()?.nodes).toEqual(before?.nodes)
        expect(f.owner.getCanvasState()?.edges).toEqual(before?.edges)
        await vi.waitFor(() => expect(f.host.generation.fetchConversation).toHaveBeenCalledWith({
            workspaceId: 'first',
            threadId: 'conversation',
        }))
        expect(f.paneEl.parentElement!.querySelector('.workspace-conversation-messages article')).toBeNull()
        expect(f.host.editors.createConversation).toHaveBeenCalledOnce()
        expect(snapshot.settings.models.imageModelIds).toEqual(['test:image'])
    })
    it('mounts and releases a blank workspace through its infrastructure ports', () => {
        const f = fixture()
        expect(f.owner.getCanvasState()).toMatchObject(state())
        f.owner.destroy()
        expect(f.owner.getCanvasState()).toBeNull()
        expect(f.releases.map(release => release.mock.calls.length)).toEqual([1, 1, 1])
        expect(f.releaseCommand).toHaveBeenCalledTimes(1)
    })
    it('isolates commands, subscriptions and renderer scopes across two canvases', () => {
        const first = fixture()
        const second = fixture({}, { workspaceId: 'second' })
        first.command('second')
        expect(libraryMounts).toHaveLength(0)
        second.command('second')
        expect(libraryMounts).toHaveLength(1)
        const secondLibrary = libraryMounts[0]
        first.owner.destroy()
        first.command('first')
        expect(libraryMounts).toHaveLength(1)
        expect(second.releases.every(release => release.mock.calls.length === 0)).toBe(true)
        expect(secondLibrary.instance.destroy).not.toHaveBeenCalled()
        expect(renderers[0].scopes.every((scope: AbortController) => scope.signal.aborted)).toBe(true)
        expect(renderers[1].scopes.some((scope: AbortController) => !scope.signal.aborted)).toBe(true)
    })

    it('suppresses queued store callbacks and imperative mutations after destruction', () => {
        const onCanvasStateChange = vi.fn()
        const f = fixture({}, { onCanvasStateChange })
        f.owner.destroy()
        onCanvasStateChange.mockClear()
        expect(() => {
            for (const changed of f.assetCallbacks) changed({ items: new Map() })

            for (const changed of f.modelCallbacks) changed()

            for (const changed of f.workspaceCallbacks) changed({ loadingStatus: LoadingStatus.error })

            f.owner.render(state(), [], [], 'second')
            f.owner.commitTransientCanvasState(state())
            f.owner.toggleMediaLibrary()
            f.owner.toggleAiChatPanel()
        }).not.toThrow()
        expect(onCanvasStateChange).not.toHaveBeenCalled()
        expect(f.owner.getCanvasState()).toBeNull()
    })

    it.each(['navigation', 'destruction'])('rejects a library insertion completing after %s', async action => {
        let finish!: (value: CanvasState) => void
        const attach = vi.fn(() =>
            new Promise<CanvasState>(resolve => void (finish = resolve))
        )
        const f = fixture({}, { onAssetAttach: attach })
        f.owner.toggleMediaLibrary()
        const library = libraryMounts.at(-1)!
        const pending = library.options.onInsertAsset({
            assetId: 'a',
            primaryCategory: 'image',
            aspectRatio: 1,
        })
        expect(attach).toHaveBeenCalledTimes(1)
        const accepted = attach.mock.calls[0] as unknown as [{ canvasState: CanvasState }]

        if (action === 'navigation')
            f.owner.render(state(), [], [], 'second')
        else
            f.owner.destroy()

        finish(accepted[0].canvasState)
        expect(await pending).toBe(false)
        expect(f.owner.getCanvasState()?.nodes ?? []).toEqual([])
        expect(library.instance.destroy).toHaveBeenCalledTimes(1)
    })

    it('accepts a library insertion in its original scene', async () => {
        const f = fixture({}, { onAssetAttach: async ({ canvasState }) => canvasState })
        f.owner.toggleMediaLibrary()
        expect(await libraryMounts.at(-1)!.options.onInsertAsset({
            assetId: 'a',
            primaryCategory: 'image',
            aspectRatio: 1,
        })).toBe(true)
        expect(f.owner.getCanvasState()?.nodes).toMatchObject([{
            type: 'image',
            assetId: 'a',
        }])
    })

    it('replaces workspace-bound libraries and prompt catalogs on navigation', () => {
        const f = fixture()
        f.owner.toggleMediaLibrary()
        const firstLibrary = libraryMounts.at(-1)!
        f.owner.render(state(), [], [], 'second')
        expect(firstLibrary.instance.destroy).toHaveBeenCalledTimes(1)
        f.owner.toggleMediaLibrary()
        expect(libraryMounts.at(-1)!.options.workspaceId).toBe('second')
        expect(f.host.capabilities.promptCatalog).toHaveBeenLastCalledWith('second', 'org')
    })

    it.each(['first', 'other'])('admits library review geometry only for its workspace (%s)', async workspaceId => {
        const canvasState: CanvasState = {
            ...state(),
            nodes: [{
                type: 'capabilityArtifact',
                nodeId: 'artifact-node',
                assetId: 'artifact',
                artifactTypeId: 'test-artifact',
                position: {
                    x: 0,
                    y: 0,
                },
                dimensions: {
                    width: 120,
                    height: 80,
                },
            }],
            aiChatPanel: {
                isOpen: true,
                topLevelMode: 'artifacts',
                contextChips: [],
            },
        }
        const f = fixture({}, { canvasState }, host => {
            vi.mocked(host.assets.refresh).mockImplementation(() => new Promise(() => {}))
            vi.mocked(host.assets.reviewGeneratedOutput).mockResolvedValue({
                success: true,
                workspaceId,
                affectedAssetIds: [],
                acceptedAssetIds: ['artifact'],
                rejectedAssetIds: [],
                supersededAssetIds: [],
                canvasGeometry: {
                    layoutRevision: 1,
                    nodes: [],
                    removedNodeIds: ['artifact-node'],
                },
            })
        })
        const library = libraryMounts.find(mount => mount.options.onAcceptAsset)!
        expect(await library.options.onAcceptAsset({ assetId: 'artifact' })).toBe(workspaceId === 'first')
        expect(f.owner.getCanvasState()?.nodes.map(node => node.nodeId)).toEqual(workspaceId === 'first' ? [] : ['artifact-node'])
    })

    it('cleans earlier mounts when the final subscription fails', () => {
        const assetRelease = vi.fn()
        const modelRelease = vi.fn()
        const commandRelease = vi.fn()
        expect(() =>
            fixture({}, {}, host => {
                host.assets.subscribe = () => assetRelease
                host.models.subscribe = () => modelRelease
                host.onOpenCapabilityLibrary = () => commandRelease
                host.workspace.subscribe = () => {
                    throw new Error('subscription failed')
                }
            })
        ).toThrow('subscription failed')
        expect(assetRelease).toHaveBeenCalledTimes(1)
        expect(modelRelease).toHaveBeenCalledTimes(1)
        expect(commandRelease).toHaveBeenCalledTimes(1)
        expect(renderers[0].scopes.every((scope: AbortController) => scope.signal.aborted)).toBe(true)
        expect(document.querySelector('.workspace-canvas-global-composer-host')).toBeNull()
    })

    it('continues cleanup when a subscription disposer throws', () => {
        const f = fixture()
        f.releases[0].mockImplementation(() => {
            throw new Error('unsubscribe')
        })
        expect(() => f.owner.destroy()).toThrow(AggregateError)
        expect(f.releases.map(release => release.mock.calls.length)).toEqual([1, 1, 1])
        expect(f.releaseCommand).toHaveBeenCalledTimes(1)
        expect(f.editorDispose).toHaveBeenCalledTimes(1)
        expect(renderers[0].scopes.every((scope: AbortController) => scope.signal.aborted)).toBe(true)
        expect(() => f.owner.destroy()).not.toThrow()
    })
})

describe('workspace presentation flags', () => {
    const workspaceId = 'first'
    const agentConfiguration = (): WorkspaceAgentConfigurationState => ({
        protocolVersion: 1,
        workspaceId,
        revision: 1,
        applied: {
            appliedAt: '2026-12-06T00:00:00.000Z',
            settings: {
                lead: { harnessId: 'lixpi' },
                modelRouting: { kind: 'account-default' },
                nativeSubagents: {
                    codex: false,
                    'claude-code': false,
                },
            },
        },
        canEdit: true,
        leadOptions: [{
            lead: {
                harnessId: 'claude-code',
                profileId: 'claude',
                runnerId: 'runner',
            },
            label: 'Claude Code',
            available: true,
        }],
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

    it('shows Workflow inside the first prompt and applies a saved profile without creating a chat', async ({ onTestFinished }) => {
        vi.useRealTimers()

        // Happy DOM omits the SVG consolidation method used by D3 transitions.
        if (!('consolidate' in window.SVGTransformList.prototype)) {
            Object.defineProperty(window.SVGTransformList.prototype, 'consolidate', {
                configurable: true,
                value: () => null,
            })
            onTestFinished(() => void Reflect.deleteProperty(window.SVGTransformList.prototype, 'consolidate'))
        }

        const configuration = agentConfiguration()
        configuration.modelProfileOptions = [{
            id: 'research',
            name: 'Research',
        }]
        const applied = agentConfiguration()
        applied.revision++
        applied.modelProfileOptions = configuration.modelProfileOptions
        applied.applied.settings.modelRouting = {
            kind: 'saved-profile',
            profileId: 'research',
        }
        const ports = {
            get: vi.fn(async () => configuration),
            update: vi.fn(async () => ({
                state: applied,
                status: 'applied' as const,
            })),
            decide: vi.fn(),
            cancel: vi.fn(),
        }
        const main = fixture({}, {}, host => void (host.conversations.agentConfiguration = ports))
        const footer = main.paneEl.parentElement!.querySelector<HTMLElement>('.workspace-canvas-global-composer .workspace-composer-actions')!
        const selector = footer.querySelector<HTMLElement>('.workspace-workflow-selector')!
        expect(selector.closest('[hidden]')).toBeNull()
        expect(footer.lastElementChild).toBe(selector)
        await vi.waitFor(() => expect(selector.querySelector('[role="combobox"]')?.getAttribute('aria-label')).toBe('Workflow for all chats in this workspace'))
        expect(selector.textContent).not.toContain('Workflow')
        const activate = (option: Element): void => void option.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Enter',
            bubbles: true,
        }))
        activate(selector.querySelector('[aria-selected="true"]')!)
        await vi.waitFor(() => expect(document.querySelector('[data-value="research"][aria-hidden="false"]')).not.toBeNull())
        activate(document.querySelector('[data-value="research"]')!)
        await vi.waitFor(() => expect(ports.update).toHaveBeenCalledExactlyOnceWith({
            workspaceId,
            expectedRevision: configuration.revision,
            selectModelRouting: true,
            settings: applied.applied.settings,
        }))
        await vi.waitFor(() => expect(selector.querySelector('[aria-selected="true"]')?.getAttribute('data-value')).toBe('research'))
        expect(main.host.conversations.create).not.toHaveBeenCalled()
        expect(main.host.conversations.submit).not.toHaveBeenCalled()
    })

    it('changes workspace configuration from Agents without reading or creating a chat', async () => {
        vi.useRealTimers()
        const main = fixture()
        const configuration = agentConfiguration()
        const ports = {
            ...main.host.conversations,
            agentHarnessInventory: async () => [{
                harness: 'claude-code' as const,
                connection: 'connected' as const,
                runnerAvailability: 'available' as const,
            }],
            agentConfiguration: {
                get: vi.fn(async () => configuration),
                update: vi.fn(async () => ({
                    status: 'rejected' as const,
                    state: configuration,
                    reason: 'WORKSPACE_AGENT_LEAD_UNAVAILABLE',
                })),
                decide: vi.fn(),
                cancel: vi.fn(),
            },
            create: vi.fn(),
            submit: vi.fn(),
            list: vi.fn(),
        } satisfies WorkspaceCanvasHost['conversations']
        const pages = new WorkspaceCanvasPages(main.paneEl, workspaceAgentsPage({
            appearance: main.host.settings,
            conversations: ports,
        }))
        pages.setWorkspace(workspaceId)
        document.body.append(pages.element)
        const choose = (page: string) => pages.element.querySelector(`.workspace-canvas-page-switch [data-value="${  page  }"]`)!.dispatchEvent(new MouseEvent('click', { bubbles: true }))

        try {
            choose('agents')
            const makeLead = () => pages.element.querySelector<HTMLButtonElement>('button[aria-label="Make Claude Code lead"]:not([disabled])')
            await vi.waitFor(() => expect(makeLead()).not.toBeNull())
            expect(ports.agentConfiguration.get).toHaveBeenCalledExactlyOnceWith({ workspaceId })
            makeLead()!.click()
            await vi.waitFor(() => expect(pages.element.textContent).toContain('This lead is unavailable.'))
            expect(ports.agentConfiguration.update).toHaveBeenCalledExactlyOnceWith({
                workspaceId,
                expectedRevision: 1,
                settings: {
                    ...configuration.applied.settings,
                    lead: configuration.leadOptions[0]!.lead,
                },
            })
            expect(main.paneEl.inert).toBe(true)
            expect(pages.element.querySelector('.workspace-agents-node-lead')?.getAttribute('data-harness')).toBe('lixpi')
            expect(ports.list).not.toHaveBeenCalled()
            expect(ports.create).not.toHaveBeenCalled()
            expect(ports.submit).not.toHaveBeenCalled()
        } finally {
            pages.destroy()
        }
    })

    it('applies the same first wheel, mouse drag and pinch gestures to Main and Agents', async () => {
        const main = fixture()
        const mainRenderer = renderers.at(-1)
        const agents = new WorkspaceAgentsCanvas(document, {
            appearance: main.host.settings,
        })
        document.body.append(agents.element)

        try {
            agents.update({
                sessions: [],
                harnesses: [],
                inventoryUnavailable: false,
                profiles: [],
                enrolledProfiles: [],
                profilesUnavailable: false,
                loading: false,
            })
            await Promise.resolve()
            const agentsRenderer = renderers.at(-1)
            expect(agentsRenderer).not.toBe(mainRenderer)
            const agentsPane = agents.element.querySelector<HTMLElement>('.workspace-pane')!
            const exercise = (pane: HTMLElement, readCamera: () => {
                x: number
                y: number
                zoom: number
            }) => {
                const cameras = []
                const wheel = (ctrlKey: boolean) => {
                    const event = new MouseEvent('wheel', {
                        bubbles: true,
                        cancelable: true,
                        clientX: 100,
                        clientY: 80,
                        ctrlKey,
                    })
                    Object.defineProperties(event, {
                        deltaX: { value: 8 },
                        deltaY: { value: -10 },
                        deltaMode: { value: 0 },
                    })
                    pane.dispatchEvent(event)
                    expect(event.defaultPrevented).toBe(true)
                    cameras.push(readCamera())
                }
                const pointer = (type: string, x: number, id: number, pointerType: 'mouse' | 'touch') => {
                    pane.dispatchEvent(new PointerEvent(type, {
                        bubbles: true,
                        cancelable: true,
                        pointerType,
                        pointerId: id,
                        clientX: x,
                        clientY: 100,
                        buttons: type === 'pointerup' ? 0 : 1,
                    }))
                }
                wheel(false)
                expect(readCamera()).toEqual({
                    x: -8,
                    y: 10,
                    zoom: 1,
                })
                pointer('pointerdown', 100, 1, 'mouse')
                pointer('pointermove', 130, 1, 'mouse')
                pointer('pointerup', 130, 1, 'mouse')
                cameras.push(readCamera())
                expect(readCamera().x).toBe(22)
                wheel(true)
                const wheelZoom = readCamera().zoom
                expect(wheelZoom).toBeGreaterThan(1)
                pointer('pointerdown', 100, 2, 'touch')
                pointer('pointerdown', 180, 3, 'touch')
                pointer('pointermove', 210, 3, 'touch')
                cameras.push(readCamera())
                expect(readCamera().zoom).toBeGreaterThan(wheelZoom)
                pointer('pointerup', 210, 3, 'touch')
                pointer('pointerup', 100, 2, 'touch')

                return cameras
            }
            const mainCameras = exercise(main.paneEl, () => mainRenderer.setViewport.mock.lastCall[0])
            expect(exercise(agentsPane, () => agentsRenderer.setViewport.mock.lastCall[0])).toEqual(mainCameras)
        } finally {
            agents.destroy()
        }
    })

    it('keeps composer, conversation panel and side panel enabled by default', () => {
        const createPrompt = vi.fn(() => () => ({
            readContent: vi.fn(() => null),
            emptyContent: vi.fn(() => null),
            applyModelPreferences: vi.fn(),
            insertCapabilityReference: vi.fn(),
            focus: vi.fn(),
            restoreContent: vi.fn(),
            destroy: vi.fn(),
        }))
        const f = fixture({}, {}, host => void (host.editors.createPrompt = createPrompt))

        expect(createPrompt).toHaveBeenCalledOnce()
        expect(f.paneEl.parentElement!.querySelector('.workspace-canvas-global-composer-host')).not.toBeNull()
        expect(f.paneEl.parentElement!.querySelector('.workspace-conversation-panel')).not.toBeNull()
        f.owner.destroy()
        expect(f.releaseCommand).toHaveBeenCalledOnce()
    })

    it('omits disabled workspace presentation and remains safe without a side panel', () => {
        const createPrompt = vi.fn()
        const createConversation = vi.fn()
        const f = fixture({}, {
            composer: false,
            conversationPanel: false,
            sidePanel: false,
        }, host => {
            host.editors.createPrompt = createPrompt
            host.editors.createConversation = createConversation
        })

        expect(createPrompt).not.toHaveBeenCalled()
        expect(createConversation).not.toHaveBeenCalled()
        expect(f.host.conversations.list).not.toHaveBeenCalled()
        expect(f.host.conversations.subscribe).not.toHaveBeenCalled()
        expect(f.paneEl.parentElement!.querySelector('.workspace-canvas-global-composer-host')).toBeNull()
        expect(f.paneEl.parentElement!.querySelector('.workspace-conversation-panel')).toBeNull()
        expect(f.releaseCommand).not.toHaveBeenCalled()

        expect(() => {
            f.owner.render(state(), [], [], 'second')
            f.owner.destroy()
        }).not.toThrow()
        expect(f.releaseCommand).not.toHaveBeenCalled()
    })

    it('mounts composer and conversation presentation independently', () => {
        const createPrompt = vi.fn(() => () => ({
            readContent: vi.fn(() => null),
            emptyContent: vi.fn(() => null),
            applyModelPreferences: vi.fn(),
            insertCapabilityReference: vi.fn(),
            focus: vi.fn(),
            restoreContent: vi.fn(),
            destroy: vi.fn(),
        }))
        const composerOnly = fixture({}, {
            composer: true,
            conversationPanel: false,
            sidePanel: false,
        }, host => void (host.editors.createPrompt = createPrompt))
        expect(createPrompt).toHaveBeenCalledOnce()
        expect(composerOnly.paneEl.querySelector('.workspace-canvas-global-composer-host')).not.toBeNull()
        expect(composerOnly.paneEl.querySelector('.workspace-conversation-panel')).toBeNull()
        expect(composerOnly.host.conversations.list).toHaveBeenCalledOnce()

        const createConversation = vi.fn(() => vi.fn(() => ({
            activate: vi.fn(),
            readContent: vi.fn(),
            submitPersisted: vi.fn(),
            destroy: vi.fn(),
        })))
        const conversationOnly = fixture({}, {
            composer: false,
            conversationPanel: true,
            sidePanel: false,
        }, host => void (host.editors.createConversation = createConversation))
        expect(createConversation).toHaveBeenCalledOnce()
        expect(conversationOnly.paneEl.parentElement!.querySelector('.workspace-canvas-global-composer-host')).toBeNull()
        expect(conversationOnly.paneEl.parentElement!.querySelector('.workspace-conversation-panel')).not.toBeNull()
        expect(conversationOnly.host.conversations.list).toHaveBeenCalledOnce()
    })
})
