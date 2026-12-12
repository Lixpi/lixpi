export type ProductPageSource = {
    id: string
    slug: string
    title: string
    markdown: string
}

const sources = import.meta.glob(
    './content/*.md',
    {
        query: '?raw',
        import: 'default',
        eager: true,
    },
) as Record<string, string>

export const productPages: readonly ProductPageSource[] = Object.entries(sources).map(([path, markdown]) => {
    const slug = path.slice('./content/'.length, -'.md'.length)
    const title = /^# (.+)$/m.exec(markdown)?.[1]

    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug))
        throw new Error(`Product page ${path} needs a lowercase, hyphenated filename`)

    if (!title)
        throw new Error(`Product page ${path} needs a level-one Markdown heading`)

    return {
        id: `product-${slug}`,
        slug,
        title,
        markdown,
    }
})
