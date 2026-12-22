import {
    mkdir,
    readFile,
    rename,
    writeFile,
} from 'node:fs/promises'
import {
    basename,
    dirname,
    join,
    resolve,
} from 'node:path'
import {
    publishCatalog,
    sha256,
    walkFiles,
    writeJson,
} from '../src/publisher.ts'
import {
    shapePathParts,
    type ShapeRecord,
} from '../src/contracts.ts'

// Source arguments are mounted read-only. Only the selected library root is written.
const [source, destination, domain, provider, ownership, attribution] = process.argv.slice(2)

if (
    !source
    || !destination
    || !domain
    || !provider
    || !['third-party', 'lixpi'].includes(ownership)
    || !attribution
)
    throw new Error('Usage: import-svg.ts SOURCE LIBRARY DOMAIN PROVIDER OWNERSHIP ATTRIBUTION')

const slug = (value: string): string =>
    value
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^[^a-z0-9]+/, '')

if (
    slug(domain) !== domain
    || slug(provider) !== provider
)
    throw new Error('Domain and provider must be lowercase identifiers')

const root = resolve(destination)
await mkdir(
    join(root, 'assets'),
    { recursive: true },
)
const identifiers = new Set<string>()

const sourceFiles = new Set(await walkFiles(source))
const awsDirectories = new Set<string>()

for (const path of sourceFiles) {
    if (
        provider === 'aws'
        && /^(Architecture-Service-Icons|Resource-Icons)[^/]*\/(Arch|Res)_[^/]+\/.*\.svg$/i.test(path)
    )
        awsDirectories.add(
            path.split('/').slice(0, 2).join('/'),
        )
}

const categoryKey = (name: string): string =>
    slug(
        name.replace(/^(Arch|Res)_/, ''),
    )
        .replace(/^app-integration$/, 'application-integration')
        .replace(/^iot$/, 'internet-of-things')

for (const sourcePath of sourceFiles) {
    if (!sourcePath.toLowerCase().endsWith('.svg'))
        continue

    const tone = provider === 'aws' && /\/Res_\d+_(Light|Dark)\//i.test(sourcePath)
    const lightPath = sourcePath.replace(/_Dark(?=\/|\.svg$)/gi, '_Light')

    if (
        tone
        && lightPath !== sourcePath
        && sourceFiles.has(lightPath)
    )
        continue

    const darkPath = sourcePath.replace(/_Light(?=\/|\.svg$)/gi, '_Dark')
    const canonicalPath = tone ? sourcePath.replace(/_\d+_(Light|Dark)\.svg$/i, '.svg') : sourcePath
    let parts = shapePathParts(provider, canonicalPath)
    let categoryDirectories: string[] | undefined

    if (
        provider === 'aws'
        && /^Category-Icons(?:_|$)/i.test(parts[0])
    ) {
        const name = basename(sourcePath, '.svg')
            .replace(/^Arch-Category_/i, '')
            .replace(/_\d+$/, '')
        categoryDirectories = [...awsDirectories].filter(directory => categoryKey(directory.split('/')[1]) === categoryKey(name)).sort()

        if (!categoryDirectories.length) {
            const serviceDirectory = [...awsDirectories].find(directory => directory.startsWith('Architecture-Service-Icons'))

            if (!serviceDirectory)
                throw new Error(`Missing AWS architecture service directory for ${name}`)

            categoryDirectories.push(`${serviceDirectory.split('/')[0]}/Arch_${name}`)
        }

        parts = [...categoryDirectories[0].split('/'), `${name}-category.svg`]
    }

    const group = parts.length > 1 ? slug(
        parts[0].replace(/_\d+$/, ''),
    ) : 'logos'
    const category = parts.length > 2 ? slug(
        parts[1].replace(/^(Arch|Res)_/, ''),
    ) : undefined
    const collection = [domain, provider, group, category].filter(Boolean).join('/')
    const remaining = parts.slice(category ? 2 : 1)
    const nameParts = remaining.length ? remaining : [parts[0]]
    const id = `${collection}/${nameParts.map(slug)
        .join('/')
        .replace(/\.svg$/, '')}`

    if (identifiers.has(id))
        throw new Error(`Identifier collision: ${id}`)

    identifiers.add(id)
    let bytes = await readFile(
        join(source, sourcePath),
    )

    if (categoryDirectories) {
        const svg = bytes.toString('utf8')
        const frame = /^[ \t]*<rect id="#879196-Border[^"]*" stroke="#879196" stroke-width="2" x="1" y="1" width="88" height="88"><\/rect>\r?\n/m
        const viewport = 'width="90px" height="90px" viewBox="0 0 90 90"'

        if (
            frame.test(svg)
            && svg.includes(viewport)
        )
            bytes = Buffer.from(
                svg.replace(frame, '').replace(viewport, 'width="80px" height="80px" viewBox="5 5 80 80"'),
            )
    }

    const hash = sha256(bytes)
    const record: ShapeRecord = {
        id,
        ...(categoryDirectories ? { categoryDirectories } : {}),
        name: basename(canonicalPath, '.svg').replace(/^(Arch|Res|Arch-Category)_/, '').replace(/_(16|32|48|64)(?=_|$)/g, '').replaceAll('_', ' ').replaceAll(
            '-',
            ' ',
        ),
        ...(tone ? {
            fillControlled: true,
            sourceVariants: [...new Set([
                sourcePath,
                darkPath,
            ])].filter(path => sourceFiles.has(path)),
        } : {}),
        domain,
        provider,
        collection,
        sourcePath,
        attribution,
        ownership: ownership as ShapeRecord['ownership'],
        asset: `assets/${id}.svg`,
        sha256: hash,
        bytes: bytes.length,
    }
    const recordPath = join(root, `registry/shapes/${id}.json`)

    try {
        const existing = JSON.parse(await readFile(recordPath, 'utf8')) as ShapeRecord

        if (existing.sourcePath !== sourcePath)
            throw new Error(`Existing identifier belongs to another source: ${id}`)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
            throw error
    }

    const assetPath = join(root, record.asset)
    await mkdir(
        dirname(assetPath),
        { recursive: true },
    )
    const temporaryAsset = `${assetPath}.${process.pid}.tmp`
    await writeFile(temporaryAsset, bytes)
    await rename(temporaryAsset, assetPath)
    await writeJson(recordPath, record)
}

const catalog = await publishCatalog(root)
process.stdout.write(
    `Imported ${identifiers.size} SVG records; registry contains ${catalog.count} shapes in ${catalog.collections.length} collections.\n`,
)
