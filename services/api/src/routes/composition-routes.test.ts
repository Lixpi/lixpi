import { type AddressInfo } from 'node:net'
import express, { type NextFunction } from 'express'
import {
    expect,
    it,
    vi,
} from 'vitest'

import {
    authenticatedCompositionRoutes,
    publicCompositionRoutes,
} from './composition-routes.ts'

const ports = vi.hoisted(() => ({
    listWorkspaces: vi.fn(async () => [{
        workspace: {
            workspaceId: 'studio',
            organizationId: 'team',
            name: 'Studio',
        },
    }]),
    organizations: vi.fn(async () => [{
        organizationId: 'team',
        name: 'Design',
    }]),
    changeAudience: vi.fn(),
    review: vi.fn(async () => ({
        digest: 'current',
        entryVersion: 2,
        revisions: [1],
        blockedDependencies: [],
        losingAccess: [],
        hasUndisclosedLosses: false,
    })),
}))

vi.mock('../helpers/auth.ts', () => ({
    jwtVerifier: {
        verify: async (token: string) => token === 'session' ? { decoded: { sub: 'member' } } : { error: true },
    },
}))
vi.mock('../services/account-request-context.ts', () => ({
    AccountRequestContext: {
        runHttp: async (_identity: unknown, _request: unknown, _response: unknown, next: NextFunction) => next(),
    },
}))
vi.mock('../services/workspace-tree.ts', () => ({
    workspaceAccessResolver: () => ({ listAccessibleWorkspaces: ports.listWorkspaces }),
}))
vi.mock('../models/organization.ts', () => ({
    default: { getUserOrganizations: ports.organizations },
}))
vi.mock('../capability-system/composition-adapter.ts', () => ({
    compositionRegistry: () => ({
        search: async (scope: { workspaceId: string } | null) => ({
            items: scope?.workspaceId === 'studio' ? [{
                entryId: 'design/review',
                latestRevision: 1,
            }] : [],
        }),
        searchOrganization: async () => ({ items: [] }),
        describeAccess: async () => ({
            workspaceId: 'studio',
            organizationId: 'team',
            kind: 'workspace',
            canMakeGlobal: true,
        }),
        getRevision: async () => ({
            content: {
                manifest: {
                    schemaVersion: 1,
                    name: 'Review',
                    description: 'Review status',
                    configuration: {},
                    requires: {
                        primitives: ['text'],
                        capabilities: [],
                    },
                    dependencies: [],
                    ports: [],
                    layout: {
                        type: 'text',
                        role: 'title',
                        value: 'Review',
                    },
                    examples: [{
                        id: 'review',
                        name: 'Review',
                        configuration: {},
                    }],
                },
            },
        }),
        audienceImpact: ports.review,
        changeAudience: ports.changeAudience,
    }),
}))

it('uses the verified account for workspace discovery and accepts only a reviewed change to the source organization', async () => {
    vi.stubEnv('COMPOSITION_CATALOG_ORGANIZATION_ID', 'trusted')
    const app = express()
    app.use(express.json())
    app.use('/api/public/compositions', publicCompositionRoutes)
    app.use('/api/compositions', authenticatedCompositionRoutes)
    const server = app.listen(0, '127.0.0.1')

    try {
        await new Promise<void>(resolve => server.once('listening', resolve))
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        const url = `${origin}/api/compositions/`
        const headers = { Authorization: 'Bearer session' }
        const promote = (data: object) => fetch(`${url}design/review/global`, {
            method: 'POST',
            headers: {
                ...headers,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(data),
        })

        expect((await fetch(url)).status).toBe(401)
        expect((await fetch(url, { headers: { Authorization: 'Bearer invalid' } })).status).toBe(401)
        const anonymous = await fetch(`${origin}/api/public/compositions/`, { headers })
        expect(await anonymous.json()).toEqual({ entries: [] })
        expect(ports.listWorkspaces).not.toHaveBeenCalled()

        const listing = await fetch(url, { headers })
        expect(listing.headers.get('cache-control')).toContain('no-store')
        expect(await listing.json()).toMatchObject({
            entries: [{
                catalog: {
                    workspaceId: 'studio',
                    workspaceName: 'Studio',
                    organizationName: 'Design',
                    canMakeGlobal: true,
                },
            }],
        })
        expect(ports.listWorkspaces).toHaveBeenCalledWith('member')
        expect(ports.organizations).toHaveBeenCalledWith({ userId: 'member' })
        expect((await promote({ workspaceId: 'other' })).status).toBe(404)
        const preview = await promote({ workspaceId: 'studio' })
        expect(await preview.json()).toMatchObject({
            digest: 'current',
            organizationName: 'Design',
            revisions: 1,
        })
        const confirmation = {
            digest: 'current',
            entryVersion: 2,
            requestId: crypto.randomUUID(),
        }
        const stale = await promote({
            workspaceId: 'studio',
            confirmation: {
                ...confirmation,
                digest: 'stale',
            },
        })
        expect(stale.status).toBe(409)
        expect(ports.changeAudience).not.toHaveBeenCalled()
        const confirmed = await promote({
            workspaceId: 'studio',
            organizationId: 'unrelated',
            audience: { kind: 'public' },
            confirmation,
        })
        expect(await confirmed.json()).toEqual({ scope: 'organization' })
        expect(ports.changeAudience).toHaveBeenCalledExactlyOnceWith({
            userId: 'member',
            workspaceId: 'studio',
            organizationId: 'team',
        }, {
            entryId: 'design/review',
            audience: { kind: 'organization' },
            expectedVersion: 2,
            expectedImpactDigest: 'current',
            requestId: confirmation.requestId,
        })
    } finally {
        vi.unstubAllEnvs()
        server.close()
    }
})
