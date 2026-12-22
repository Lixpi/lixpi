export const shapePathParts = (
    provider: string,
    path: string,
): string[] => path.split('/').filter(part => part && (provider !== 'aws' || !/^(?:(?:Arch-Category|Res)_)?\d+(?:_(?:Light|Dark))?$/i.test(part)))

export type ShapeRecord = {
    categoryDirectories?: string[]
    fillControlled?: boolean
    sourceVariants?: string[]
    id: string
    name: string
    domain: string
    provider: string
    collection: string
    sourcePath: string
    attribution: string
    ownership: 'third-party' | 'lixpi'
    asset: string
    sha256: string
    bytes: number
}

export type ShapeCollection = {
    categoryShapes?: Record<string, string>
    directories?: string[]
    id: string
    name: string
    domain: string
    provider: string
    count: number
    pages: string[]
}

export type ShapeCatalog = {
    schemaVersion: 1
    revision: string
    count: number
    collections: ShapeCollection[]
}

export type ShapePage = {
    schemaVersion: 1
    collection: string
    shapes: ShapeRecord[]
}

export const isShapeId = (value: string): boolean => value.length <= 512 && value.split('/').length >= 4 && value.split('/').every(
    part => /^[a-z0-9][a-z0-9._-]*$/.test(part),
)

export const shapeDirectories = (shape: ShapeRecord): string[] => shape.categoryDirectories ?? [shapePathParts(shape.provider, shape.sourcePath).slice(
    0,
    -1,
).join('/')]

export const isShapeRecord = (value: unknown): value is ShapeRecord => {
    if (
        !value
        || typeof value !== 'object'
    )
        return false

    const record = value as ShapeRecord

    return (
        typeof record.id === 'string'
            && isShapeId(record.id)
            && ['name', 'domain', 'provider', 'collection', 'sourcePath', 'attribution'].every(
                key => typeof record[key as keyof ShapeRecord] === 'string',
            )
            && ['third-party', 'lixpi'].includes(record.ownership)
            && /^[a-f0-9]{64}$/.test(record.sha256)
            && record.asset === `assets/${record.id}.svg`
            && Number.isSafeInteger(record.bytes)
            && record.bytes > 0
    )
}
