import { Lifetime } from '@lixpi/canvas-engine/frontend/runtime'
import {
    createArtifactLibraryPanel,
    createMediaLibraryPanel,
    createCapabilityLibraryPanel,
} from '@lixpi/canvas-components/workspace/library'
import { html } from '@lixpi/ui-primitives/dom'
import {
    userId,
    workspaceId,
} from './fixtures.ts'
import { ensureArtifactStyles } from './artifact-fixtures.ts'
import { FixtureCapabilityCatalog } from './capability-fixtures.ts'
import { PanelExample } from './panel-examples.ts'

type Library = 'artifacts' | 'media' | 'capabilities'
type LibraryState = Library | 'empty' | 'error'

export class LibraryExample extends PanelExample {
    private content = new Lifetime()
    private readonly mount = html`<div className="canvas-workspace-library-stage"></div>` as HTMLElement
    private scope = 'all'
    private query = ''

    constructor(host: HTMLElement, library: Library) {
        super(
            host,
            library === 'capabilities'
                ? 'Choose a catalog state and inspect the available tools.'
                : 'Filter assets by scope or title and select an item to inspect its details.',
        )

        try {
            this.frame.stage.append(this.mount)
            this.lifetime.own(() => this.content.destroy())
            this.render(library)

            if (library === 'capabilities')
                this.frame.select(
                    'Catalog state',
                    library,
                    { capabilities: 'Populated', empty: 'Empty', error: 'Load error' },
                    value => this.render(value as LibraryState),
                )
            else {
                this.frame.select(
                    'Asset scope',
                    this.scope,
                    { all: 'All scopes', workspace: 'Workspace', user: 'User', organization: 'Organization' },
                    scope => {
                        this.scope = scope
                        this.render(library)
                    },
                )
                this.frame.text('Asset title filter', this.query, query => {
                    this.query = query
                    this.render(library)
                })
            }

            const factory = {
                artifacts: 'createArtifactLibraryPanel',
                media: 'createMediaLibraryPanel',
                capabilities: 'createCapabilityLibraryPanel',
            }[library]
            this.frame.code(() => [
                `import { ${factory} } from '@lixpi/canvas-components/workspace/library'`,
                '',
                `const panel = ${factory}(options)`,
                ...(library === 'capabilities'
                    ? ['host.append(panel.element)', 'void panel.load()']
                    : ['panel.mountInto(host)']),
                'return () => panel.destroy()',
            ].join('\n'))
        } catch (error) {
            this.lifetime.destroy()

            throw error
        }
    }

    private render(mode: LibraryState): void {
        this.content.destroy()
        this.content = new Lifetime()
        this.mount.replaceChildren()
        const common = {
            document: this.mount.ownerDocument,
            workspaceId,
            userId,
            assets: {
                ...this.fixtures.libraryAssets,
                list: async query => {
                    const page = await this.fixtures.libraryAssets.list(query)

                    return {
                        ...page,
                        items: page.items.filter(
                            item =>
                                (this.scope === 'all' || item.scope === this.scope)
                                && item.title.toLowerCase().includes(
                                    this.query.toLowerCase(),
                                ),
                        ),
                    }
                },
            },
            onError: this.frame.error,
        } satisfies Parameters<typeof createArtifactLibraryPanel>[0] extends infer T ? Omit<T, 'frontendRegistry' | 'sharedRegistry' | 'ensureStyles'> : never

        if (mode === 'artifacts') {
            const view = createArtifactLibraryPanel({
                ...common,
                frontendRegistry: this.fixtures.artifacts.frontend,
                sharedRegistry: this.fixtures.artifacts.shared,
                ensureStyles: ensureArtifactStyles,
                onInsertAsset: async item => {
                    this.frame.report(`Added ${item.title} through the local library port.`)

                    return true
                },
                onAcceptAsset: async asset => {
                    this.fixtures.updateAsset(asset.assetId, { generatedOutputReview: { status: 'accepted' } })
                    this.frame.report(`Accepted local Artifact ${asset.title}.`)

                    return true
                },
            })
            this.content.own(() => view.destroy())
            view.mountInto(this.mount)
        } else if (mode === 'media') {
            const view = createMediaLibraryPanel({
                ...common,
                tooltipHideDelayMs: 120,
                prepareRenditionUrls: async () => this.fixtures.renditionUrl,
                mountEditor: this.fixtureHost.assetDetails.mountEditor,
                attestSubjectIdentity: this.fixtureHost.assetDetails.attestSubjectIdentity,
                removeFromLibrary: async assetId => {
                    this.fixtures.assets.delete(assetId)
                    this.frame.report('Removed the Asset from the local fixture catalog.')

                    return {}
                },
                onInsertAsset: async item => {
                    this.frame.report(`Added ${item.title} through the local library port.`)

                    return true
                },
            })
            this.content.own(() => view.destroy())
            view.mountInto(this.mount)
        } else {
            const view = createCapabilityLibraryPanel({
                document: this.mount.ownerDocument,
                client: new FixtureCapabilityCatalog(mode === 'capabilities'
                    ? 'populated'
                    : mode === 'empty'
                        ? 'empty'
                        : 'error'),
                onAttach: reference => this.frame.report(`Selected local Tool reference ${reference.displayName}.`),
            })
            this.content.own(() => view.destroy())
            this.mount.append(view.element)
            void view.load()
        }

        this.frame.report(`Showing ${mode}. All mutations use memory.`)
    }
}
