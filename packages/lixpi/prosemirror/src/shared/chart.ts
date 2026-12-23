import {
    parseChartSpec,
    type ChartSpec,
} from '@lixpi/constants'
import {
    type NodeSpec,
} from 'prosemirror-model'

export const chartNodeType = 'chart'

export const parseChartJson = (text: string): ChartSpec | null => {
    try {
        return parseChartSpec(
            JSON.parse(text),
        )
    } catch {
        return null
    }
}

export const parseChartMarkdown = (text: string): ChartSpec | null => {
    const match = /^\s*```chart[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*\s*$/.exec(text)

    return match ? parseChartJson(match[1]!) : null
}

export const formatChartMarkdown = (spec: unknown): string => {
    try {
        return `\n\`\`\`chart\n${JSON.stringify(
            parseChartSpec(spec),
        )}\n\`\`\`\n`
    } catch {
        return ''
    }
}

export const chartNodeSpec = {
    group: 'block',
    atom: true,
    selectable: true,
    draggable: true,
    attrs: {
        spec: {
            validate: (value: unknown) => void parseChartSpec(value),
        },
    },
    parseDOM: [{
        tag: 'figure[data-chart-spec]',
        getAttrs(dom: HTMLElement) {
            const spec = parseChartJson(dom.getAttribute('data-chart-spec') ?? '')

            return spec ? { spec } : false
        },
    }],
    toDOM(node) {
        const spec = parseChartSpec(node.attrs.spec)

        return [
            'figure',
            {
                'data-chart-spec': JSON.stringify(spec),
                class: 'prosemirror-chart',
            },
            ['figcaption', spec.title],
        ]
    },
    leafText: node => formatChartMarkdown(node.attrs.spec),
} as NodeSpec
