export type ProductPageSource = {
    id: string
    parentId?: string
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

// The Product section opens its first page. Keep the overview first and
// append newly discovered guides after the introductory reading order.
const guides = [
    {
        slug: 'system-architecture',
        children: ['authentication-and-permissions', 'distributed-architecture', 'certificate-management'],
    },
    { slug: 'prosemirror-transactions' },
    {
        slug: 'agent-orchestration',
        children: ['agent-harnesses', 'agent-swarms'],
    },
    { slug: 'capabilities' },
]
const guideOrder = guides.flatMap(guide => [guide.slug, ...(guide.children ?? [])])

const guidePosition = (slug: string): number => {
    const index = guideOrder.indexOf(slug)

    return index < 0 ? guideOrder.length : index
}

export const productPages: readonly ProductPageSource[] = Object.entries(sources).map(([path, markdown]) => {
    const slug = path.slice('./content/'.length, -'.md'.length)
    const title = /^# (.+)$/m.exec(markdown)?.[1]

    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug))
        throw new Error(`Product page ${path} needs a lowercase, hyphenated filename`)

    if (!title)
        throw new Error(`Product page ${path} needs a level-one Markdown heading`)

    const parent = guides.find(guide => guide.children?.includes(slug))

    return {
        id: `product-${slug}`,
        parentId: parent ? `product-${parent.slug}` : undefined,
        slug,
        title,
        markdown,
    }
}).sort((left, right) => guidePosition(left.slug) - guidePosition(right.slug))
