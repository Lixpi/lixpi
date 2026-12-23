// @vitest-environment happy-dom
import {
    DOMParser,
    DOMSerializer,
} from 'prosemirror-model'
import {
    describe,
    expect,
    it,
} from 'vitest'

import {
    chartNodeType,
    formatChartMarkdown,
    parseChartMarkdown,
} from './chart.ts'
import {
    DOCUMENT_TYPE,
    createCoreDocumentKindRegistry,
} from './document-kinds.ts'
import { collectProseMirrorText } from './thread-doc.ts'

const spec = {
    kind: 'bar',
    title: 'Run totals',
    columns: ['Run', 'Cost'],
    rows: [['First', 23], ['Second', 47]],
}

const pinnedSpec = {
    ...spec,
    definition: {
        id: 'bar-soft',
        revision: 3,
    },
}

describe('chart blocks', () => {
    it.each([
        {
            name: 'an unpinned',
            spec,
        },
        {
            name: 'a pinned',
            spec: pinnedSpec,
        },
    ])('preserves $name spec in document JSON and HTML clipboard serialization', ({ spec }) => {
        const registry = createCoreDocumentKindRegistry()
        const schema = registry.schema(DOCUMENT_TYPE.ASSET_CONTENT)
        const chart = schema.nodes[chartNodeType]!.create({ spec })

        const doc = schema.topNodeType.create(
            null,
            chart,
        )
        const reloaded = registry.parse(
            DOCUMENT_TYPE.ASSET_CONTENT,
            doc.toJSON(),
        )
        expect(reloaded.firstChild?.attrs.spec).toEqual(spec)

        const host = document.createElement('div')
        host.append(DOMSerializer.fromSchema(schema).serializeFragment(doc.content))
        const pasted = DOMParser.fromSchema(schema).parse(host)

        expect(pasted.firstChild?.attrs.spec).toEqual(spec)
        expect(doc.textContent.trim()).toBe(formatChartMarkdown(spec).trim())
        expect(collectProseMirrorText(chart.toJSON()).trim()).toBe(formatChartMarkdown(spec).trim())
    })

    it('parses only complete chart fences with validated data', () => {
        expect(parseChartMarkdown(formatChartMarkdown(spec))).toEqual(spec)
        expect(parseChartMarkdown('```chart\n{}\n```')).toBeNull()
        expect(parseChartMarkdown(`\`\`\`chart\n${  JSON.stringify(spec)}`)).toBeNull()
        expect(parseChartMarkdown(`\`\`\`json\n${  JSON.stringify(spec)  }\n\`\`\``)).toBeNull()
    })

    it('rejects invalid chart attributes on document reload', () => {
        const registry = createCoreDocumentKindRegistry()

        expect(() => registry.parse(
            DOCUMENT_TYPE.ASSET_CONTENT,
            {
                type: 'doc',
                content: [{
                    type: chartNodeType,
                    attrs: { spec: {} },
                }],
            },
        )).toThrow()
    })
})
