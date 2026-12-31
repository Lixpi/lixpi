import {
    createAuthClient,
    type AuthClientInstance,
} from '@lixpi/auth-client'

type Session = {
    subject: string
    expiresAt: number
}

// These claims only track which session the page is displaying. The API
// verifies the bearer before returning any account data.
const readSession = (token: string): Session | undefined => {
    try {
        const payload = atob(
            token.split('.')[1].replaceAll('-', '+').replaceAll('_', '/'),
        )
        const bytes = Uint8Array.from(payload, character => character.charCodeAt(0))
        const claims = JSON.parse(
            new TextDecoder().decode(bytes),
        ) as {
            exp?: unknown
            sub?: unknown
        } | null

        if (
            typeof claims?.sub !== 'string'
            || !claims.sub
            || typeof claims.exp !== 'number'
            || !Number.isFinite(claims.exp)
            || claims.exp * 1000 <= Date.now()
        )
            return undefined

        return {
            subject: claims.sub,
            expiresAt: claims.exp * 1000,
        }
    } catch {
        return undefined
    }
}

export class DocumentationAuth {
    private client?: AuthClientInstance
    private initialization?: Promise<void>
    private session?: Session
    private sessionRevision = 0
    private tokenLookup?: Promise<string | false>
    private expiryTimer?: ReturnType<typeof setTimeout>
    private readonly listeners = new Set<() => void>()

    initialize(): Promise<void> {
        return (this.initialization ??= this.initializeClient())
    }

    private async initializeClient(): Promise<void> {
        const audience = import.meta.env.VITE_AUTH0_AUDIENCE
        const clientId = import.meta.env.VITE_AUTH0_CLIENT_ID ?? ''
        const domain = import.meta.env.VITE_AUTH0_DOMAIN ?? ''
        const mockDomain = import.meta.env.VITE_MOCK_AUTH0_DOMAIN ?? ''
        const mockEnabled = import.meta.env.VITE_MOCK_AUTH === 'true'

        if (
            !audience
            || (mockEnabled ? !mockDomain : !clientId || !domain)
        )
            return

        try {
            const callback = new URL('/', window.location.origin).href
            this.client = createAuthClient({
                auth: {
                    audience,
                    clientId,
                    domain,
                    logoutReturnTo: callback,
                    redirectUri: callback,
                    requireExplicitLogin: true,
                    mock: {
                        domain: mockDomain,
                        enabled: mockEnabled,
                    },
                },
                features: { currentUser: false },
            })
            await this.client.init()
            await this.readToken(this.client)
        } catch {
            // A failed callback must still leave the documentation usable.
        }
    }

    isSignedIn(): boolean {
        return this.session !== undefined && this.session.expiresAt > Date.now()
    }

    subscribe(listener: () => void): () => void {
        this.listeners.add(listener)

        return () => void this.listeners.delete(listener)
    }

    async signIn(): Promise<void> {
        await this.initialize()

        if (!this.client)
            throw new Error('Lixpi sign-in is unavailable.')

        await this.client.login()
    }

    async signOut(): Promise<void> {
        this.sessionRevision += 1
        this.setSession(undefined)

        // Finish any in-flight SDK refresh before clearing the SDK cache.
        try {
            await this.tokenLookup
        } catch {}

        await this.client?.logout()
    }

    async getToken(): Promise<string> {
        const subject = this.session?.subject
        const token = this.client
            && this.isSignedIn()
            && (await this.readToken(this.client))

        if (
            !token
            || this.session?.subject !== subject
        )
            throw new Error('Sign in to view your building blocks.')

        return token
    }

    private async readToken(client: AuthClientInstance): Promise<string | false> {
        const revision = this.sessionRevision
        const lookup = (this.tokenLookup ??= client.getTokenSilently())
        let token: string | false = false

        try {
            token = await lookup
        } catch {
        } finally {
            if (this.tokenLookup === lookup)
                this.tokenLookup = undefined
        }

        if (revision !== this.sessionRevision)
            return false

        const session = token ? readSession(token) : undefined
        this.setSession(session)

        return session ? token : false
    }

    private setSession(session: Session | undefined): void {
        const changed = this.session?.subject !== session?.subject
        this.session = session
        clearTimeout(this.expiryTimer)

        if (session)
            this.watchExpiry(session.expiresAt)

        if (changed) {
            this.sessionRevision += 1

            for (const listener of this.listeners)
                listener()
        }
    }

    private watchExpiry(expiresAt: number): void {
        const remaining = expiresAt - Date.now()

        if (remaining <= 0) {
            this.setSession(undefined)

            return
        }

        this.expiryTimer = setTimeout(
            () => this.watchExpiry(expiresAt),
            Math.min(remaining, 2_147_483_647),
        )
    }
}

export const documentationAuth = new DocumentationAuth()
