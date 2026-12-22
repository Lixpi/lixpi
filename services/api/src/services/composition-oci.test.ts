import { createHash } from 'node:crypto'
import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import { createCompositionImageVerifier } from './composition-oci.ts'

const hash = (value: string) => `sha256:${createHash('sha256').update(value).digest('hex')}`

const config = {
    registryUrl: 'https://oci.example',
    repositoryPrefix: 'compositions',
    registryToken: 'registry-synthetic-token',
    retentionUrl: 'https://retention.example/verify',
    retentionToken: 'retention-synthetic-token',
}
const organizationId = 'tenant'
const repository = `oci.example/compositions/${createHash('sha256').update(organizationId).digest('hex')}/workload`

const layer = {
    digest: hash('layer'),
    mediaType: 'application/vnd.oci.image.layer.v1.tar',
    size: 5,
}
const child = (architecture: 'amd64' | 'arm64') => {
    const configJson = JSON.stringify({
        architecture,
        os: 'linux',
    })
    const configDescriptor = {
        digest: hash(configJson),
        size: Buffer.byteLength(configJson),
        mediaType: 'application/vnd.oci.image.config.v1+json',
    }
    const manifestJson = JSON.stringify({
        schemaVersion: 2,
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        config: configDescriptor,
        layers: [layer],
    })
    const manifestDescriptor = {
        digest: hash(manifestJson),
        size: Buffer.byteLength(manifestJson),
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        platform: {
            architecture,
            os: 'linux',
        },
    }

    return {
        configJson,
        configDescriptor,
        manifestJson,
        manifestDescriptor,
    }
}
const entries = [child('amd64'), child('arm64')]
const index = JSON.stringify({
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: entries.map(entry => entry.manifestDescriptor),
})
const request = {
    organizationId,
    repository,
    digest: hash(index),
}

describe('OCI runtime image retention', () => {
    it('verifies a tenant-scoped retained image index, architectures, metadata hashes and referenced layers', async () => {
        const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
            const pathname = new URL(String(url)).pathname

            if (new URL(String(url)).origin === 'https://retention.example')
                return Response.json({
                    ...request,
                    retained: true,
                    retention: 'until-explicit-release',
                })

            if (pathname.endsWith(request.digest))
                return new Response(index)

            if (pathname.endsWith(layer.digest)) {
                expect(init?.method).toBe('HEAD')

                return new Response(null, { headers: {
                    'docker-content-digest': layer.digest,
                    'content-length': String(layer.size),
                } })
            }

            for (const entry of entries) {
                if (pathname.endsWith(entry.manifestDescriptor.digest))
                    return new Response(entry.manifestJson)

                if (pathname.endsWith(entry.configDescriptor.digest))
                    return new Response(entry.configJson)
            }

            return new Response(null, { status: 404 })
        })
        const verifier = createCompositionImageVerifier(config, fetcher)
        expect(await verifier.verifyRetained(request)).toEqual({
            repository,
            digest: request.digest,
            architectures: ['amd64', 'arm64'],
            byteSize: Buffer.byteLength(index) + layer.size + entries.reduce((sum, entry) => sum + entry.manifestDescriptor.size + entry.configDescriptor.size, 0),
        })
        expect(fetcher.mock.calls.every(([, init]) => init?.redirect === 'error')).toBe(true)
        expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith(layer.digest))).toHaveLength(1)
    })

    it('rejects cross-tenant and foreign registry identities before any network request', async () => {
        const fetcher = vi.fn()
        const verifier = createCompositionImageVerifier(config, fetcher)
        expect(await verifier.verifyRetained({
            ...request,
            organizationId: 'someone-else',
        })).toBeNull()
        expect(await verifier.verifyRetained({
            ...request,
            repository: 'foreign.example/workload',
        })).toBeNull()
        expect(fetcher).not.toHaveBeenCalled()
    })

    it('fails closed for missing retention, incorrect manifest bytes, or unconfigured credentials', async () => {
        const missing = vi.fn(async () => Response.json({
            ...request,
            retained: false,
        }))
        expect(await createCompositionImageVerifier(config, missing).verifyRetained(request)).toBeNull()
        expect(missing).toHaveBeenCalledTimes(1)
        const corrupted = vi.fn(async () => Response.json({
            ...request,
            retained: true,
            retention: 'until-explicit-release',
        }))
        expect(await createCompositionImageVerifier(config, corrupted).verifyRetained(request)).toBeNull()
        const unconfigured = vi.fn()
        expect(await createCompositionImageVerifier({
            ...config,
            retentionToken: '',
        }, unconfigured).verifyRetained(request)).toBeNull()
        expect(unconfigured).not.toHaveBeenCalled()
    })
})
