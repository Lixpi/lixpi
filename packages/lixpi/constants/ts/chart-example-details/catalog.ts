import {
    chartKindRules,
    type ChartSpec,
} from '../chart.ts'
import { chartGuidance } from '../chart-guidance.ts'
import examples from '../chart-examples.json' with { type: 'json' }

// Source data for the registry generator and tests. Applications read published
// definitions through ChartRegistryClient, which keeps this out of their bundles.
//
// Titles and categories adapted from Apache ECharts examples (Apache-2.0).
// See ECHARTS-EXAMPLES-LICENSE and dev-tools/echarts/sync.py.

type Template = {
    kind: string
    name: string
    description: string
    data: string
    sample: ChartSpec
}

const template = (
    kind: string,
    name: string,
    description: string,
    title: string,
    columns: string[],
    rows: ChartSpec['rows'],
): Template => ({
    kind,
    name,
    description,
    data: chartKindRules[kind]!.data,
    sample: {
        kind,
        title,
        columns,
        rows,
    },
})
const trend = [
    ['Jan', 23, 14],
    ['Feb', 35, 19],
    ['Mar', 30, 25],
    ['Apr', 58, 34],
    ['May', 47, 28],
    ['Jun', 71, 42],
]
const share = [
    ['Compute', 45],
    ['Storage', 29],
    ['Network', 18],
    ['Other', 8],
]
const links = [
    ['Search', 'Trial', 22],
    ['Referral', 'Trial', 13],
    ['Trial', 'Paid', 25],
    ['Trial', 'Free', 10],
]

export const chartCatalog: readonly Template[] = [
    template(
        'line',
        'Line',
        'Show changes over time.',
        'Orders by month',
        ['Month', 'Online', 'Retail'],
        trend,
    ),
    template(
        'bar',
        'Bar',
        'Compare quantities across categories.',
        'Orders by channel',
        ['Month', 'Online', 'Retail'],
        trend,
    ),
    template(
        'area',
        'Area',
        'Emphasize volume over time.',
        'Monthly traffic',
        ['Month', 'Direct', 'Search'],
        trend,
    ),
    template(
        'stackedBar',
        'Stacked bar',
        'Compare totals and their components.',
        'Orders by channel',
        ['Month', 'Online', 'Retail'],
        trend,
    ),
    template(
        'pie',
        'Pie',
        'Show a few shares of one total.',
        'Cloud costs',
        ['Service', 'Cost'],
        share,
    ),
    template(
        'donut',
        'Doughnut',
        'Compare proportions of a whole.',
        'Cloud costs',
        ['Service', 'Cost'],
        share,
    ),
    template(
        'scatter',
        'Scatter',
        'Check the relationship between two measures.',
        'Latency and load',
        ['Requests', 'Milliseconds'],
        [[10, 15], [23, 24], [35, 22], [40, 41], [45, 39], [60, 70], [66, 55], [75, 82]],
    ),
    template(
        'funnel',
        'Funnel',
        'Show drop-off across stages.',
        'Conversion',
        ['Stage', 'Visitors'],
        [['Visits', 100], ['Trials', 72], ['Purchases', 32]],
    ),
    template(
        'gauge',
        'Gauge',
        'Show a single percentage against a target.',
        'Capacity',
        ['Metric', 'Percent'],
        [['Used', 68]],
    ),
    template(
        'treemap',
        'Treemap',
        'Compare many parts by area.',
        'Cloud costs',
        ['Service', 'Cost'],
        share,
    ),
    template(
        'heatmap',
        'Heatmap',
        'Find concentrations across two dimensions.',
        'Tickets by shift',
        ['Day', 'Shift', 'Count'],
        ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].flatMap((day, i) => ['AM', 'PM', 'Night'].map((shift, j) => [day, shift, (i * 7 + j * 3) % 13])),
    ),
    template(
        'radar',
        'Radar',
        'Compare profiles with common scales.',
        'Quality scores',
        ['Team', 'Speed', 'Accuracy', 'Coverage', 'Reliability'],
        [['A', 8, 5, 7, 9], ['B', 6, 9, 8, 6]],
    ),
    template(
        'candlestick',
        'Candlestick',
        'Compare opening and closing prices and trading ranges.',
        'Daily prices',
        ['Day', 'Open', 'Close', 'Low', 'High'],
        [['Mon', 20, 23, 19, 25], ['Tue', 23, 22, 19, 24], ['Wed', 22, 28, 20, 29], ['Thu', 28, 26, 24, 30]],
    ),
    template(
        'boxplot',
        'Box plot',
        'Compare distributions and spread.',
        'Response times',
        ['Region', 'Min', 'Q1', 'Median', 'Q3', 'Max'],
        [['West', 1, 4, 6, 8, 13], ['East', 3, 7, 9, 12, 18]],
    ),
    template(
        'sankey',
        'Sankey',
        'Follow quantities through a sequence.',
        'Trial conversion',
        ['From', 'To', 'Count'],
        links,
    ),
    template(
        'graph',
        'Network',
        'Show connections between entities.',
        'Customer journeys',
        ['From', 'To', 'Count'],
        links,
    ),
    template(
        'parallel',
        'Parallel coordinates',
        'Compare observations across several measures.',
        'Model benchmarks',
        ['Model', 'Speed', 'Quality', 'Cost'],
        [['A', 8, 5, 4], ['B', 6, 9, 8], ['C', 7, 6, 5]],
    ),
]

export const chartExamples = examples.map(example => {
    const family = chartCatalog.find(item => item.kind === example.category)
    const guidance = family ? `${family.description} ${family.data}` : chartGuidance[example.category]!

    return {
        ...example,
        guidance,
    }
})
