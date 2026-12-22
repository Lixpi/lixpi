import { createHash } from 'node:crypto'
import {
    type CompositionImage,
    type CompositionImagePort,
} from '../models/composition-contracts.ts'

type OciVerifierConfig = {
    registryUrl: string
    repositoryPrefix: string
    registryToken: string
    retentionUrl: string
    retentionToken: string
}

type Descriptor = {
    digest: string
    size: number
    mediaType: string
    platform?: {
        architecture: string
        os: string
    }
}
type Manifest = {
    schemaVersion: number
    mediaType: string
    manifests?: Descriptor[]
    config?: Descriptor
    layers?: Descriptor[]
}

const acceptedManifests = [
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.docker.distribution.manifest.v2+json',
]
const indexMediaTypes = acceptedManifests.filter(type => type.includes('index') || type.includes('list'))
const digestPattern = /^sha256:[a-f0-9]{64}$/
const repositoryPath = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/
const maximumMetadataSize = 4 * 1024 * 1024

const validatedUrl = (
    value: string,
    originOnly = false,
): URL => {
    const url = new URL(value)

    if (
        url.protocol !== 'https:'
        || url.username
        || url.password
        || url.search
        || url.hash
        || (originOnly && url.pathname !== '/')
    )
        throw new Error('COMPOSITION_OCI_URL_INVALID')

    return url
}

const validDescriptor = (value: Descriptor | undefined): value is Descriptor => Boolean(
    value && digestPattern.test(value.digest) && Number.isSafeInteger(value.size) && value.size > 0 && typeof value.mediaType === 'string',
)

const hash = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`

const readBounded = async (response: Response): Promise<Uint8Array> => {
    if (
        !response.ok
        || !response.body
    )
        throw new Error('COMPOSITION_OCI_OBJECT_UNAVAILABLE')

    if (Number(
        response.headers.get('content-length'),
    ) > maximumMetadataSize)
        throw new Error('COMPOSITION_OCI_METADATA_TOO_LARGE')

    const chunks: Uint8Array[] = []
    const reader = response.body.getReader()
    let length = 0

    try {
        while (true) {
            const part = await reader.read()

            if (part.done)
                break

            length += part.value.byteLength

            if (length > maximumMetadataSize) {
                await reader.cancel()

                throw new Error('COMPOSITION_OCI_METADATA_TOO_LARGE')
            }

            chunks.push(part.value)
        }
    } finally {
        reader.releaseLock()
    }

    return Buffer.concat(chunks, length)
}

class OciVerifier implements CompositionImagePort {
    constructor(
        private readonly config: OciVerifierConfig,
        private readonly fetcher: typeof fetch,
    ) {}

    async verifyRetained(request: {
        organizationId: string
        repository: string
        digest: string
    }): Promise<CompositionImage | null> {
        try {
            const registry = validatedUrl(this.config.registryUrl, true)
            const retention = validatedUrl(this.config.retentionUrl)

            if (
                !this.config.registryToken
                || !this.config.retentionToken
                || !repositoryPath.test(this.config.repositoryPrefix)
            )
                return null

            const organizationNamespace = createHash('sha256').update(request.organizationId).digest('hex')
            const expectedPrefix = `${registry.host}/${this.config.repositoryPrefix}/${organizationNamespace}/`

            if (
                !digestPattern.test(request.digest)
                || !request.repository.startsWith(expectedPrefix)
            )
                return null

            const repository = request.repository.slice(registry.host.length + 1)

            if (!repositoryPath.test(repository))
                return null

            const retentionResponse = await this.fetcher(
                retention,
                {
                    method: 'POST',
                    headers: {
                        authorization: `Bearer ${this.config.retentionToken}`,
                        'content-type': 'application/json',
                    },
                    body: JSON.stringify(request),
                    redirect: 'error',
                    signal: AbortSignal.timeout(10000),
                },
            )
            const proof = JSON.parse(
                Buffer.from(await readBounded(retentionResponse)).toString('utf8'),
            ) as {
                organizationId: string
                repository: string
                digest: string
                retained: boolean
                retention: string
            }

            if (
                proof.organizationId !== request.organizationId
                || proof.repository !== request.repository
                || proof.digest !== request.digest
                || !proof.retained
                || proof.retention !== 'until-explicit-release'
            )
                return null

            const objects = new Map<string, number>()
            const architectures = new Set<string>()
            const base = `${registry.origin}/v2/${repository}`
            const root = await this.manifest(
                base,
                request.digest,
                objects,
            )

            if (indexMediaTypes.includes(root.mediaType)) {
                if (
                    !Array.isArray(root.manifests)
                    || root.manifests.length < 1
                    || root.manifests.length > 16
                )
                    return null

                for (const descriptor of root.manifests) {
                    if (
                        !validDescriptor(descriptor)
                        || descriptor.platform?.os !== 'linux'
                        || !['amd64', 'arm64'].includes(descriptor.platform.architecture)
                    )
                        return null

                    const architecture = await this.image(
                        base,
                        await this.manifest(
                            base,
                            descriptor.digest,
                            objects,
                            descriptor.size,
                        ),
                        objects,
                    )

                    if (architecture !== descriptor.platform.architecture)
                        return null

                    architectures.add(architecture)
                }
            } else
                architectures.add(await this.image(
                    base,
                    root,
                    objects,
                ))

            const byteSize = [...objects.values()].reduce((sum, size) => sum + size, 0)

            if (
                !Number.isSafeInteger(byteSize)
                || !architectures.size
            )
                return null

            return {
                repository: request.repository,
                digest: request.digest,
                byteSize,
                architectures: [...architectures].sort(),
            }
        } catch {
            return null
        }
    }

    private async manifest(
        base: string,
        digest: string,
        objects: Map<string, number>,
        expectedSize?: number,
    ): Promise<Manifest> {
        const response = await this.request(
            `${base}/manifests/${digest}`,
            'GET',
            acceptedManifests.join(', '),
        )
        const bytes = await readBounded(response)

        if (
            hash(bytes) !== digest
            || (expectedSize !== undefined && expectedSize !== bytes.byteLength)
        )
            throw new Error('COMPOSITION_OCI_MANIFEST_DIGEST_MISMATCH')

        const manifest = JSON.parse(
            Buffer.from(bytes).toString('utf8'),
        ) as Manifest

        if (
            manifest.schemaVersion !== 2
            || !acceptedManifests.includes(manifest.mediaType)
        )
            throw new Error('COMPOSITION_OCI_MANIFEST_INVALID')

        objects.set(digest, bytes.byteLength)

        return manifest
    }

    private async image(
        base: string,
        manifest: Manifest,
        objects: Map<string, number>,
    ): Promise<string> {
        if (
            !validDescriptor(manifest.config)
            || !Array.isArray(manifest.layers)
            || manifest.layers.length > 128
            || indexMediaTypes.includes(manifest.mediaType)
        )
            throw new Error('COMPOSITION_OCI_IMAGE_INVALID')

        const config = manifest.config
        const configBytes = await readBounded(await this.request(`${base}/blobs/${config.digest}`, 'GET'))

        if (
            hash(configBytes) !== config.digest
            || configBytes.byteLength !== config.size
        )
            throw new Error('COMPOSITION_OCI_CONFIG_MISMATCH')

        const platform = JSON.parse(
            Buffer.from(configBytes).toString('utf8'),
        ) as {
            os: string
            architecture: string
        }

        if (
            platform.os !== 'linux'
            || !['amd64', 'arm64'].includes(platform.architecture)
        )
            throw new Error('COMPOSITION_OCI_IMAGE_PLATFORM_UNSUPPORTED')

        objects.set(config.digest, config.size)

        for (const layer of manifest.layers) {
            if (!validDescriptor(layer))
                throw new Error('COMPOSITION_OCI_LAYER_INVALID')

            if (objects.has(layer.digest)) {
                if (objects.get(layer.digest) !== layer.size)
                    throw new Error('COMPOSITION_OCI_LAYER_MISMATCH')

                continue
            }

            const response = await this.request(`${base}/blobs/${layer.digest}`, 'HEAD')

            if (
                !response.ok
                || response.headers.get('docker-content-digest') !== layer.digest
                || Number(
                    response.headers.get('content-length'),
                ) !== layer.size
            )
                throw new Error('COMPOSITION_OCI_LAYER_UNAVAILABLE')

            objects.set(layer.digest, layer.size)
        }

        return platform.architecture
    }

    private async request(
        url: string,
        method: 'GET' | 'HEAD',
        accept = 'application/octet-stream',
    ): Promise<Response> {
        return await this.fetcher(
            url,
            {
                method,
                headers: {
                    authorization: `Bearer ${this.config.registryToken}`,
                    accept,
                },
                redirect: 'error',
                signal: AbortSignal.timeout(10000),
            },
        )
    }
}

export const createCompositionImageVerifier = (
    config: OciVerifierConfig,
    fetcher: typeof fetch = fetch,
): CompositionImagePort => new OciVerifier(config, fetcher)

export const compositionImages: CompositionImagePort = {
    verifyRetained: async request => await createCompositionImageVerifier({
        registryUrl: process.env.COMPOSITION_OCI_REGISTRY_URL ?? '',
        repositoryPrefix: process.env.COMPOSITION_OCI_REPOSITORY_PREFIX ?? '',
        registryToken: process.env.COMPOSITION_OCI_REGISTRY_BEARER_TOKEN ?? '',
        retentionUrl: process.env.COMPOSITION_OCI_RETENTION_URL ?? '',
        retentionToken: process.env.COMPOSITION_OCI_RETENTION_TOKEN ?? '',
    }).verifyRetained(request),
}
