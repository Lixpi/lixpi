// The navigation, the example catalogue and the gallery share these families.
// Each one is an Apache example category with its own page.
export type ChartFamily = {
    // Page ID, used in `/domains/<id>`.
    id: string
    // Category name in the Apache catalog.
    category: string
    title: string
    // Template kinds this page lists beside the Apache examples.
    templates: readonly string[]
    // Drawn by ECharts GL, which Apache publishes separately.
    gl: boolean
}

export type ChartGroup = {
    title: string
    families: readonly ChartFamily[]
}

const family = (
    category: string,
    title: string,
    relatedTemplates: readonly string[] = [],
): ChartFamily => ({
    id: `charts-${category}`,
    category,
    title,
    templates: [category, ...relatedTemplates],
    gl: false,
})

const glFamily = (
    category: string,
    title: string,
): ChartFamily => ({
    ...family(category, title),
    gl: true,
})

export const chartGroups: readonly ChartGroup[] = [
    {
        title: 'Trends and comparisons',
        families: [
            family(
                'line',
                'Line',
                ['area'],
            ),
            family(
                'bar',
                'Bar',
                ['stackedBar'],
            ),
            family('pictorialBar', 'Pictorial bar'),
            family('candlestick', 'Candlestick'),
            family('themeRiver', 'Theme river'),
            family('calendar', 'Calendar'),
        ],
    },
    {
        title: 'Parts of a whole',
        families: [
            family(
                'pie',
                'Pie',
                ['donut'],
            ),
            family('sunburst', 'Sunburst'),
            family('treemap', 'Treemap'),
            family('funnel', 'Funnel'),
            family('gauge', 'Gauge'),
        ],
    },
    {
        title: 'Distributions and correlations',
        families: [
            family('scatter', 'Scatter'),
            family('heatmap', 'Heatmap'),
            family('boxplot', 'Box plot'),
            family('radar', 'Radar'),
            family('parallel', 'Parallel coordinates'),
            family('matrix', 'Matrix'),
        ],
    },
    {
        title: 'Flows and hierarchies',
        families: [
            family('graph', 'Network'),
            family('sankey', 'Sankey'),
            family('chord', 'Chord'),
            family('tree', 'Tree'),
        ],
    },
    {
        title: 'Maps and routes',
        families: [
            family('map', 'Map'),
            glFamily('map3D', '3D map'),
            glFamily('geo3D', '3D geography'),
            glFamily('globe', 'Globe'),
            glFamily('lines3D', '3D routes'),
            glFamily('linesGL', 'Large route sets'),
            glFamily('flowGL', 'Flow field'),
        ],
    },
    {
        title: '3D and large data',
        families: [
            glFamily('bar3D', '3D bar'),
            glFamily('line3D', '3D line'),
            glFamily('scatter3D', '3D scatter'),
            glFamily('surface', '3D surface'),
            glFamily('scatterGL', 'Large scatter'),
            glFamily('graphGL', 'Large network'),
        ],
    },
    {
        title: 'Custom and data-driven',
        families: [
            family('custom', 'Custom'),
            family('graphic', 'Graphic'),
            family('dataset', 'Dataset'),
            family('other', 'Other'),
        ],
    },
]

export const chartFamilies: readonly ChartFamily[] = chartGroups.flatMap(group => group.families)
