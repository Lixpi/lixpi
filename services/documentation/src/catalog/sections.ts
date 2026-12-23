// The navigation has top-level groups, each holding blocks of packages. The
// User Interface group has two blocks: canvas packages, and the general UI
// packages every Lixpi browser application shares. Each package is one
// collapsible section whose children are its domains. The Building Blocks
// group lists its pages directly.

export type DocumentationGroup = {
    id: string
    title: string
}

export type DocumentationBlock = {
    id: string
    // A block without a title lists its pages directly under the group, with
    // no heading or package rows in between.
    title?: string
    group: string
}

// How a section's pages treat the inspector: `open` shows it, `closed` starts
// with it closed behind its toggle, and `none` removes the panel and toggle.
export type DocumentationInspectorMode = 'open' | 'closed' | 'none'

export type DocumentationSection = {
    id: string
    title: string
    block: string
    packageName: string
    // Defaults to `open`.
    inspector?: DocumentationInspectorMode
}

export const documentationGroups: readonly DocumentationGroup[] = [
    {
        id: 'product',
        title: 'Product',
    },
    {
        id: 'building-blocks',
        title: 'Building Blocks',
    },
    {
        id: 'user-interface',
        title: 'User Interface',
    },
]

export const documentationBlocks: readonly DocumentationBlock[] = [
    {
        id: 'product-guides',
        title: 'Understand Lixpi',
        group: 'product',
    },
    {
        id: 'building-blocks',
        group: 'building-blocks',
    },
    {
        id: 'canvas',
        title: 'Canvas',
        group: 'user-interface',
    },
    {
        id: 'ui',
        title: 'UI components',
        group: 'user-interface',
    },
]

export const documentationSections: readonly DocumentationSection[] = [
    {
        id: 'svg-primitives',
        title: 'SVG primitives',
        block: 'ui',
        packageName: '@lixpi/svg-primitives',
    },
    {
        id: 'svg-shapes-library',
        title: 'SVG shapes library',
        block: 'ui',
        packageName: '@lixpi/svg-shapes-library',
        inspector: 'closed',
    },
    {
        id: 'product',
        title: 'Product documentation',
        block: 'product-guides',
        packageName: 'Lixpi',
        inspector: 'closed',
    },
    {
        id: 'building-blocks',
        title: 'Building Blocks',
        block: 'building-blocks',
        packageName: 'Lixpi',
        inspector: 'none',
    },
    {
        id: 'canvas-engine',
        title: 'Canvas engine',
        block: 'canvas',
        packageName: '@lixpi/canvas-engine',
    },
    {
        id: 'canvas-components',
        title: 'Canvas components',
        block: 'canvas',
        packageName: '@lixpi/canvas-components',
    },
    {
        id: 'themes',
        title: 'Themes',
        block: 'ui',
        packageName: '@lixpi/themes',
    },
    {
        id: 'ui-kit',
        title: 'UI kit',
        block: 'ui',
        packageName: '@lixpi/ui-kit',
    },
    {
        id: 'ui-primitives',
        title: 'UI primitives',
        block: 'ui',
        packageName: '@lixpi/ui-primitives',
    },
    {
        id: 'prosemirror',
        title: 'ProseMirror',
        block: 'ui',
        packageName: '@lixpi/prosemirror',
    },
    {
        id: 'prosemirror-themes',
        title: 'ProseMirror themes',
        block: 'ui',
        packageName: '@lixpi/prosemirror-themes',
    },
    {
        id: 'web-client-service-factory',
        title: 'Web client service factory',
        block: 'ui',
        packageName: '@lixpi/web-client-service-factory',
    },
]

export const getDocumentationSection = (sectionId: string): DocumentationSection | undefined => documentationSections.find(
    section => section.id === sectionId,
)
