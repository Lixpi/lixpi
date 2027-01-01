import {
    type AuthSessionCache,
    type WebClientAuthConfig,
} from './types.ts'

export class ScopedAuthSessionCache {
    private readonly prefix: string
    private readonly pendingWrites = new Set<Promise<void>>()
    private acceptingWrites = true

    constructor(
        private readonly cache: AuthSessionCache,
        mode: 'auth0' | 'localauth0',
        config: WebClientAuthConfig,
    ) {
        const scope = JSON.stringify([
            mode,
            config.domain,
            config.clientId,
            config.audience,
        ])
        this.prefix = `lixpi-auth:v1:${scope}:`
    }

    get active(): boolean {
        return this.acceptingWrites
    }

    async get(key: string): Promise<string | null> {
        if (!this.active)
            return null

        const value = await this.cache.get(`${this.prefix}${key}`)

        return this.active ? value : null
    }

    async set(
        key: string,
        value: string,
    ): Promise<void> {
        if (!this.active)
            return

        const write = this.cache.set(`${this.prefix}${key}`, value)
        this.pendingWrites.add(write)

        try {
            await write
        } finally {
            this.pendingWrites.delete(write)
        }
    }

    async stopWrites(): Promise<void> {
        // A refresh that completes after sign-out must not restore the session.
        this.acceptingWrites = false
        await Promise.allSettled(this.pendingWrites)
    }

    remove = (key: string): Promise<void> => this.cache.remove(`${this.prefix}${key}`)

    async keys(): Promise<string[]> {
        const keys = await this.cache.keys()

        return keys.filter(key => key.startsWith(this.prefix)).map(key => key.slice(this.prefix.length))
    }
}
