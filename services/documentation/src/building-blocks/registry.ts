import {
    PublicCompositionClient,
    type CatalogEntry,
} from '@lixpi/svg-shapes-library/public-composition-client'
import {
    type CompositionSummary,
} from '@lixpi/svg-shapes-library/compositions'

export type DocumentationAccount = {
    isSignedIn: () => boolean
    getToken: () => Promise<string>
    signIn: () => Promise<void>
    signOut: () => Promise<void>
    subscribe: (changed: () => void) => () => void
}

export type BlockMetadata = CatalogEntry['catalog']

export const blockMetadata = (entry: CompositionSummary): BlockMetadata =>
    (entry as Partial<CatalogEntry>).catalog ?? {
        origin: 'lixpi',
        scope: 'public',
    }

export const blockScope = (metadata: BlockMetadata): string => {
    if (metadata.origin === 'lixpi')
        return 'Built in by Lixpi'

    const workspace = metadata.workspaceName
    const organization = metadata.organizationName

    if (metadata.scope === 'organization')
        return ['Created by an agent', 'Global', organization, workspace && `From ${workspace}`].filter(Boolean).join(' · ')

    if (metadata.scope === 'public')
        return ['Created by an agent', 'Public', workspace && `From ${workspace}`].filter(Boolean).join(' · ')

    return [
        'Created by an agent',
        metadata.scope === 'selected' ? 'Shared with selected workspaces' : 'Workspace',
        workspace ?? metadata.sharedWorkspaceName,
        organization,
    ].filter(Boolean).join(' · ')
}

export type PromotionPreview = {
    digest: string
    entryVersion: number
    organizationName: string
    revisions: number
    blocked: boolean
}

// Private reads and writes always go through the documentation origin. Public
// registry overrides must never receive the signed-in user's credentials.
export class WorkspaceCatalogClient extends PublicCompositionClient {
    constructor(
        private readonly account: DocumentationAccount,
        metadata?: BlockMetadata,
    ) {
        super({
            baseUrl: new URL('/api/compositions/', window.location.origin),
            fetch: async (input, options) => {
                const url = new URL(
                    String(input),
                )

                if (metadata?.workspaceId)
                    url.searchParams.set('workspaceId', metadata.workspaceId)
                else if (metadata?.organizationId)
                    url.searchParams.set('organizationId', metadata.organizationId)

                return await authorizedRequest(
                    account,
                    url,
                    options,
                )
            },
        })
    }

    forEntry(metadata: BlockMetadata): WorkspaceCatalogClient {
        return new WorkspaceCatalogClient(this.account, metadata)
    }

    private async promote(
        entryId: string,
        workspaceId: string,
        signal: AbortSignal,
        preview?: PromotionPreview,
    ) {
        const response = await authorizedRequest(
            this.account,
            new URL(`${entryId}/global`, this.baseUrl),
            {
                method: 'POST',
                signal,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    workspaceId,
                    ...(preview && { confirmation: {
                        digest: preview.digest,
                        entryVersion: preview.entryVersion,
                        requestId: crypto.randomUUID(),
                    } }),
                }),
            },
        )

        if (!response.ok)
            throw new Error(
                response.status === 409
                    ? 'The block changed. Refresh and review it again.'
                    : 'Could not change access. Check your permissions and try again.',
            )

        return await response.json()
    }

    async previewGlobal(
        entryId: string,
        workspaceId: string,
        signal: AbortSignal,
    ): Promise<PromotionPreview> {
        return await this.promote(
            entryId,
            workspaceId,
            signal,
        )
    }

    async makeGlobal(
        entryId: string,
        workspaceId: string,
        signal: AbortSignal,
        preview: PromotionPreview,
    ): Promise<void> {
        const result = await this.promote(
            entryId,
            workspaceId,
            signal,
            preview,
        )

        if (result.scope !== 'organization')
            throw new Error('Could not confirm the change. Refresh the catalog.')
    }
}

const authorizedRequest = async (
    account: DocumentationAccount,
    url: URL,
    options: RequestInit = {},
): Promise<Response> => {
    if (
        url.origin !== window.location.origin
        || !url.pathname.startsWith('/api/compositions/')
        || !account.isSignedIn()
    )
        throw new Error('Sign in to access your blocks.')

    const token = await account.getToken()
    options.signal?.throwIfAborted()

    if (
        !account.isSignedIn()
        || !token
    )
        throw new Error('Sign in to access your blocks.')

    const headers = new Headers(options.headers)
    headers.set('Authorization', `Bearer ${token}`)

    return await fetch(
        url,
        {
            ...options,
            cache: 'no-store',
            credentials: 'omit',
            redirect: 'error',
            headers,
        },
    )
}
