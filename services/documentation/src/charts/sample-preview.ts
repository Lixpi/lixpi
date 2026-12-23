import { html } from '@lixpi/ui-primitives/dom'
import {
    type EChartsOption,
    type PictorialBarSeriesOption,
    type PieSeriesOption,
    type SunburstSeriesOption,
} from 'echarts'
import { whenNearViewport } from './near-viewport.ts'

// Apache publishes no thumbnail for these examples. Each entry is a small chart
// written for this gallery that shows the feature its example teaches. The data
// is invented and no Apache example code is copied or run.
type Sample = {
    caption: string
    option: () => EChartsOption
}

type Series = EChartsOption['series']

type TreeNode = {
    name: string
    value?: number
    children?: TreeNode[]
}

type Point = [number, number]

const stage = {
    width: 320,
    height: 240,
}
const accent = '#5470c6'
const highlight = '#ee6666'
const muted = '#98a2b3'
const outline = '#d0d5dd'

// =============================================================================
// SAMPLE DATA
// =============================================================================

const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']
const years = ['2022', '2023', '2024']
const online = [12, 20, 15, 26, 18]
const retail = [9, 14, 19, 12, 22]
const partner = [6, 8, 11, 9, 14]
const shares = [
    ['Search', 38],
    ['Direct', 27],
    ['Email', 20],
    ['Video', 15],
].map(
    ([name, value]) => ({
        name: String(name),
        value: Number(value),
    }),
)
const longShares = shares.map(
    ({
        name,
        value,
    }) => ({
        name: `${name} traffic from returning visitors`,
        value,
    }),
)
const productRows = [
    ['product', 'amount', 'score'],
    ['Tea', 32, 71],
    ['Cocoa', 58, 58],
    ['Coffee', 74, 89],
    ['Juice', 45, 64],
]
const produce: TreeNode[] = [
    {
        name: 'Fruit',
        children: [
            {
                name: 'Citrus',
                children: [
                    {
                        name: 'Lemon',
                        value: 4,
                    },
                    {
                        name: 'Lime',
                        value: 3,
                    },
                ],
            },
            {
                name: 'Berry',
                value: 4,
            },
        ],
    },
    {
        name: 'Grain',
        children: [
            {
                name: 'Oat',
                value: 4,
            },
            {
                name: 'Rye',
                value: 3,
            },
        ],
    },
]

// Fixed pseudo-random numbers keep every preview identical between visits.
const noise = (seed: number): number => {
    const value = Math.sin(seed * 12.9898) * 43758.5453

    return value - Math.floor(value)
}

const cloud = (
    count: number,
    seed: number,
    [x, y]: Point,
    spread: number,
): Point[] => Array.from(
    { length: count },
    (_, i) => [
        x + (noise(seed + i * 4) + noise(seed + i * 4 + 1) - 1) * spread,
        y + (noise(seed + i * 4 + 2) + noise(seed + i * 4 + 3) - 1) * spread,
    ],
)

// =============================================================================
// SCHEMATIC MAPS
// =============================================================================

const regionMap = 'lixpi-sample-regions'
const floorMap = 'lixpi-sample-floor-plan'
const regionColumns = [74, 88, 101, 114, 129]
const regionRows = [18, 28, 39, 50]
const regionNames = Array.from({ length: 12 }, (_, i) => `Region ${String.fromCodePoint(65 + i)}`)
const regionValues = regionNames.map(
    (name, i) => ({
        name,
        value: Math.round(noise(i + 3) * 100),
    }),
)

// Neighbours share these corners, so the regions meet without gaps. The shapes
// are abstract and do not describe real borders.
const regionCorner = (
    column: number,
    row: number,
): Point => [
    regionColumns[column]! + Math.sin(column * 5 + row * 3) * 3,
    regionRows[row]! + Math.cos(column * 4 + row * 7) * 2.5,
]

const sampleRegions = {
    type: 'FeatureCollection' as const,
    features: regionNames.map((name, i) => {
        const column = i % 4
        const row = Math.floor(i / 4)

        return {
            type: 'Feature' as const,
            properties: { name },
            geometry: {
                type: 'Polygon' as const,
                coordinates: [[
                    regionCorner(column, row),
                    regionCorner(column + 1, row),
                    regionCorner(column + 1, row + 1),
                    regionCorner(column, row + 1),
                    regionCorner(column, row),
                ]],
            },
        }
    }),
}

const floorPlan = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 130">
        <rect name="Studio" x="5" y="5" width="110" height="70" fill="#e0eaff" stroke="#667085" stroke-width="2"/>
        <rect name="Office" x="115" y="5" width="80" height="45" fill="#d1fadf" stroke="#667085" stroke-width="2"/>
        <rect name="Kitchen" x="115" y="50" width="80" height="75" fill="#fef0c7" stroke="#667085" stroke-width="2"/>
        <rect name="Hall" x="5" y="75" width="110" height="50" fill="#fee4e2" stroke="#667085" stroke-width="2"/>
    </svg>
`

// Approximate longitude, latitude and an invented reading.
const cities = [
    {
        name: 'Beijing',
        value: [116.4, 39.9, 92],
    },
    {
        name: 'Shanghai',
        value: [121.5, 31.2, 64],
    },
    {
        name: 'Guangzhou',
        value: [113.3, 23.1, 48],
    },
    {
        name: 'Chengdu',
        value: [104.1, 30.7, 77],
    },
    {
        name: 'Urumqi',
        value: [87.6, 43.8, 58],
    },
    {
        name: 'Harbin',
        value: [126.6, 45.8, 71],
    },
    {
        name: 'Kunming',
        value: [102.7, 25, 26],
    },
    {
        name: 'Lhasa',
        value: [91.1, 29.7, 18],
    },
]

const geo = (extra: Record<string, unknown> = {}): EChartsOption['geo'] => ({
    map: regionMap,
    left: 12,
    right: 12,
    top: 28,
    bottom: 14,
    silent: true,
    itemStyle: {
        areaColor: '#eef2f6',
        borderColor: muted,
    },
    ...extra,
})

const darkGeo = (): EChartsOption['geo'] =>
    geo({
        itemStyle: {
            areaColor: '#1d2939',
            borderColor: '#475467',
        },
    })

// =============================================================================
// SHARED LAYOUTS
// =============================================================================

const heading = (text: string) => ({
    text,
    left: 'center',
    top: 5,
    textStyle: { fontSize: 14 },
})

const plotGrid = {
    top: 40,
    right: 18,
    bottom: 28,
    left: 38,
}

const plot = (
    series: Series,
    extra: EChartsOption = {},
): EChartsOption => ({
    grid: plotGrid,
    xAxis: {
        type: 'category',
        data: days,
    },
    yAxis: {
        type: 'value',
        splitNumber: 3,
    },
    series,
    ...extra,
})

const pie = (
    series: PieSeriesOption = {},
    extra: EChartsOption = {},
): EChartsOption => ({
    series: [{
        type: 'pie',
        radius: '58%',
        center: ['50%', '54%'],
        data: shares,
        ...series,
    }],
    ...extra,
})

const numericAxes: EChartsOption = {
    xAxis: {
        type: 'value',
        min: 0,
        max: 100,
        splitNumber: 4,
    },
    yAxis: {
        type: 'value',
        min: 0,
        max: 100,
        splitNumber: 4,
    },
}

const clusters: Series = [
    {
        type: 'scatter',
        name: 'First group',
        symbolSize: 7,
        data: cloud(
            40,
            11,
            [36, 40],
            34,
        ),
    },
    {
        type: 'scatter',
        name: 'Second group',
        symbolSize: 7,
        data: cloud(
            40,
            307,
            [66, 62],
            30,
        ),
    },
]

const horizontalSlider = {
    type: 'slider' as const,
    xAxisIndex: 0,
    start: 15,
    end: 75,
    height: 18,
    bottom: 8,
}

const verticalSlider = {
    type: 'slider' as const,
    yAxisIndex: 0,
    start: 10,
    end: 85,
    width: 16,
    right: 8,
}

const zoomScatter = (
    dataZoom: EChartsOption['dataZoom'],
    right = 18,
): EChartsOption =>
    plot(
        clusters,
        {
            ...numericAxes,
            dataZoom,
            grid: {
                top: 32,
                right,
                bottom: 56,
                left: 38,
            },
        },
    )

const timeline = {
    axisType: 'category' as const,
    data: years,
    currentIndex: 1,
    autoPlay: false,
    left: 16,
    right: 16,
    bottom: 0,
}

const timelineGrid = {
    top: 36,
    right: 18,
    bottom: 74,
    left: 38,
}

const map = (visualMap: EChartsOption['visualMap']): EChartsOption => ({
    visualMap,
    series: [{
        type: 'map',
        map: regionMap,
        left: 76,
        right: 10,
        top: 28,
        bottom: 14,
        itemStyle: { borderColor: '#ffffff' },
        data: regionValues,
    }],
})

const continuousScale = {
    type: 'continuous' as const,
    min: 0,
    max: 100,
    left: 4,
    bottom: 10,
    itemWidth: 12,
    itemHeight: 90,
    inRange: { color: ['#e0eaff', '#2f55d4'] },
}

const piecewiseScale = {
    type: 'piecewise' as const,
    left: 4,
    bottom: 10,
    itemWidth: 12,
    itemHeight: 10,
    inRange: { color: ['#d1fadf', '#fec84b', '#d92d20'] },
}

const floor = (extra: Record<string, unknown> = {}): EChartsOption => ({
    geo: {
        map: floorMap,
        left: 24,
        right: 24,
        top: 34,
        bottom: 20,
        silent: true,
        ...extra,
    },
})

const pictorial = (
    data: PictorialBarSeriesOption['data'],
    series: PictorialBarSeriesOption = {},
): EChartsOption =>
    plot(
        [{
            type: 'pictorialBar',
            symbol: 'roundRect',
            data,
            ...series,
        }],
        {
            yAxis: {
                type: 'value',
                max: 100,
                splitNumber: 2,
            },
        },
    )

const polar = (
    angleAxis: EChartsOption['angleAxis'],
    title: string,
): EChartsOption => ({
    title: heading(title),
    polar: {
        center: ['50%', '56%'],
        radius: '66%',
    },
    angleAxis: {
        type: 'category',
        data: days,
        ...angleAxis,
    } as EChartsOption['angleAxis'],
    radiusAxis: {
        axisLabel: { show: false },
        splitNumber: 3,
    },
    series: [{
        type: 'bar',
        coordinateSystem: 'polar',
        colorBy: 'data',
        data: online,
    }],
})

const sunburst = (
    data: SunburstSeriesOption['data'] = produce,
    series: SunburstSeriesOption = {},
): EChartsOption => ({
    series: [{
        type: 'sunburst',
        radius: ['12%', '88%'],
        center: ['50%', '52%'],
        nodeClick: false,
        data,
        ...series,
    }],
})

// Fades everything outside the branch that the example would highlight.
const highlightBranch = (
    nodes: readonly TreeNode[],
    names: ReadonlySet<string>,
): SunburstSeriesOption['data'] =>
    nodes.map(
        node => ({
            ...node,
            itemStyle: { opacity: names.has(node.name) ? 1 : 0.18 },
            children: node.children ? highlightBranch(node.children, names) : undefined,
        }),
    )

// The styling tutorial adds one change per step to the same pie.
const styledPie = (step: number): EChartsOption => {
    const dark = step >= 3
    const itemStyle: PieSeriesOption['itemStyle'] = {}

    if (step >= 2) {
        itemStyle.shadowBlur = 24
        itemStyle.shadowColor = 'rgba(0, 0, 0, 0.45)'
    }

    if (step >= 5)
        itemStyle.color = '#c23531'

    return pie(
        {
            roseType: step >= 1 ? 'radius' : undefined,
            itemStyle,
            label: { color: dark ? 'rgba(255, 255, 255, 0.75)' : '#344054' },
            labelLine: step >= 4
                ? {
                    smooth: 0.2,
                    length: 8,
                    length2: 14,
                    lineStyle: { color: 'rgba(255, 255, 255, 0.4)' },
                }
                : {},
        },
        {
            ...(dark ? { backgroundColor: '#2c343c' } : {}),
            ...(step >= 5
                ? {
                    visualMap: {
                        show: false,
                        min: 5,
                        max: 45,
                        inRange: { colorLightness: [0.25, 0.75] },
                    },
                }
                : {}),
        },
    )
}

const dashedFrame = (
    left: number,
    top: number,
    width: number,
    height: number,
) => ({
    type: 'rect' as const,
    left,
    top,
    z: 100,
    shape: {
        width,
        height,
    },
    style: {
        fill: 'none',
        stroke: highlight,
        lineWidth: 1.5,
        lineDash: [5, 4],
    },
})

const richText = (
    text: string,
    rich: Record<string, Record<string, unknown>>,
    extra: Record<string, unknown> = {},
): EChartsOption => ({
    graphic: [{
        type: 'text',
        left: 'center',
        top: 'middle',
        style: {
            text,
            rich,
            fontSize: 15,
            fill: '#344054',
            backgroundColor: '#f8fafc',
            borderColor: outline,
            borderWidth: 1,
            borderRadius: 6,
            padding: 14,
            ...extra,
        },
    }],
})

const twoRenderers = (
    title: string,
    names: readonly [string, string],
): EChartsOption => ({
    title: [
        heading(title),
        ...names.map(
            (text, i) => ({
                text,
                left: i ? '74%' : '28%',
                top: 34,
                textAlign: 'center' as const,
                textStyle: { fontSize: 12 },
            }),
        ),
    ],
    grid: [
        {
            left: 28,
            right: '54%',
            top: 62,
            bottom: 28,
        },
        {
            left: '56%',
            right: 14,
            top: 62,
            bottom: 28,
        },
    ],
    xAxis: [0, 1].map(
        gridIndex => ({
            type: 'category' as const,
            gridIndex,
            data: ['A', 'B', 'C', 'D', 'E'],
        }),
    ),
    yAxis: [0, 1].map(
        gridIndex => ({
            type: 'value' as const,
            gridIndex,
            splitNumber: 2,
        }),
    ),
    series: [0, 1].map(
        i => ({
            type: 'line' as const,
            xAxisIndex: i,
            yAxisIndex: i,
            smooth: true,
            areaStyle: { opacity: 0.25 },
            data: online,
        }),
    ),
})

const polygonOnMap = (corners: readonly Point[]) => ({
    type: 'custom' as const,
    coordinateSystem: 'geo' as const,
    data: [0],
    renderItem: (_params: unknown, api: { coord?: (value: number[]) => number[] }) => ({
        type: 'polygon' as const,
        shape: { points: corners.map(corner => api.coord!(corner)) },
        style: {
            fill: 'rgba(238, 102, 102, 0.28)',
            stroke: highlight,
            lineWidth: 2,
        },
    }),
})

const connectedNodes = [
    ['Search', 20, 60],
    ['Trial', 100, 10],
    ['Email', 100, 110],
    ['Paid', 190, 35],
    ['Support', 190, 100],
].map(
    ([name, x, y]) => ({
        name: String(name),
        x: Number(x),
        y: Number(y),
    }),
)
const connections = [
    ['Search', 'Trial'],
    ['Search', 'Email'],
    ['Trial', 'Paid'],
    ['Email', 'Paid'],
    ['Paid', 'Support'],
].map(
    ([source, target]) => ({
        source: source!,
        target: target!,
    }),
)

const decals = {
    enabled: true,
    label: { enabled: false },
    decal: { show: true },
}

// =============================================================================
// SAMPLES
// =============================================================================

const samples: Record<string, Sample> = {
    'effectScatter-map': {
        caption: 'air quality readings with halos on a schematic map',
        option: () => ({
            title: heading('Air quality'),
            geo: geo(),
            series: [
                {
                    type: 'scatter',
                    coordinateSystem: 'geo',
                    symbolSize: 26,
                    itemStyle: {
                        color: highlight,
                        opacity: 0.22,
                    },
                    data: cities,
                },
                {
                    // Ripples stay off so the preview does not move.
                    type: 'effectScatter',
                    coordinateSystem: 'geo',
                    showEffectOn: 'emphasis',
                    symbolSize: 11,
                    itemStyle: { color: highlight },
                    data: cities,
                },
            ],
        }),
    },
    'heatmap-map': {
        caption: 'air quality density cells on a schematic map',
        option: () => ({
            title: heading('Air quality density'),
            geo: geo(),
            visualMap: {
                show: false,
                min: 0,
                max: 1,
                inRange: {
                    color: ['#d1e9ff', '#fec84b', '#d92d20'],
                    opacity: [0.15, 0.85],
                },
            },
            series: [{
                type: 'scatter',
                coordinateSystem: 'geo',
                symbol: 'rect',
                symbolSize: [13, 12],
                data: Array.from(
                    { length: 220 },
                    (_, i) => {
                        const x = 78 + (i % 20) * 2.4
                        const y = 21 + Math.floor(i / 20) * 2.4
                        const near = Math.exp(-((x - 115) ** 2 + (y - 36) ** 2) / 90)
                        const far = Math.exp(-((x - 92) ** 2 + (y - 31) ** 2) / 60)

                        return [x, y, Math.min(1, near + far * 0.7)]
                    },
                ),
            }],
        }),
    },
    'matrix-mini-bar-data-collection': {
        caption: 'a matrix with a small bar chart in each cell',
        option: () => {
            const cells = Array.from(
                { length: 6 },
                (_, i) => ({
                    column: i % 2,
                    row: Math.floor(i / 2),
                }),
            )

            return {
                title: heading('Bars by region and quarter'),
                matrix: {
                    left: 16,
                    right: 16,
                    top: 36,
                    bottom: 14,
                    x: { data: ['Q1', 'Q2'] },
                    y: { data: ['North', 'East', 'South'] },
                },
                grid: cells.map(
                    ({
                        column,
                        row,
                    }) => ({
                        coordinateSystem: 'matrix' as const,
                        coord: [column, row],
                        left: 10,
                        right: 10,
                        top: 6,
                        bottom: 4,
                    }),
                ),
                xAxis: cells.map(
                    (_, gridIndex) => ({
                        type: 'category' as const,
                        gridIndex,
                        show: false,
                        data: days,
                    }),
                ),
                yAxis: cells.map(
                    (_, gridIndex) => ({
                        type: 'value' as const,
                        gridIndex,
                        show: false,
                        min: 0,
                        max: 100,
                    }),
                ),
                series: cells.map(
                    (_, i) => ({
                        type: 'bar' as const,
                        xAxisIndex: i,
                        yAxisIndex: i,
                        itemStyle: { color: accent },
                        data: days.map((_day, day) => 25 + noise(i * 7 + day) * 70),
                    }),
                ),
            }
        },
    },
    'geo-lines': {
        caption: 'migration routes from one city on a schematic map',
        option: () => ({
            backgroundColor: '#101828',
            geo: darkGeo(),
            series: [
                {
                    type: 'lines',
                    coordinateSystem: 'geo',
                    symbol: ['none', 'arrow'],
                    symbolSize: 8,
                    lineStyle: {
                        color: '#fec84b',
                        width: 1.5,
                        opacity: 0.8,
                        curveness: 0.22,
                    },
                    data: cities.slice(1).map(
                        city => ({
                            coords: [
                                cities[0]!.value.slice(0, 2),
                                city.value.slice(0, 2),
                            ],
                        }),
                    ),
                },
                {
                    type: 'scatter',
                    coordinateSystem: 'geo',
                    symbolSize: 8,
                    itemStyle: { color: '#fec84b' },
                    data: cities,
                },
            ],
        }),
    },
    'geo-map-scatter': {
        caption: 'a colored region map and points that share one schematic map',
        option: () => ({
            geo: geo(),
            visualMap: {
                show: false,
                min: 0,
                max: 100,
                seriesIndex: 0,
                inRange: { color: ['#e0eaff', '#7f9cf5'] },
            },
            series: [
                {
                    type: 'map',
                    map: regionMap,
                    geoIndex: 0,
                    data: regionValues,
                },
                {
                    type: 'scatter',
                    coordinateSystem: 'geo',
                    symbol: 'pin',
                    symbolSize: 28,
                    itemStyle: { color: highlight },
                    data: cities,
                },
            ],
        }),
    },
    'map-polygon': {
        caption: 'a polygon drawn over a schematic map',
        option: () => ({
            geo: geo(),
            series: [polygonOnMap([[92, 42], [108, 45], [121, 37], [113, 25], [98, 28]])] as Series,
        }),
    },
    'scatter-map': {
        caption: 'city readings scaled by value on a schematic map',
        option: () => ({
            title: heading('Air quality'),
            geo: geo(),
            series: [{
                type: 'scatter',
                coordinateSystem: 'geo',
                data: cities.map(
                    city => ({
                        ...city,
                        symbolSize: 6 + city.value[2]! / 5,
                    }),
                ),
                label: {
                    show: true,
                    position: 'right',
                    formatter: '{b}',
                    fontSize: 10,
                },
                labelLayout: { hideOverlap: true },
            }],
        }),
    },
    'scatter-map-brush': {
        caption: 'a brushed area on a schematic map with a bar chart of the selected cities',
        option: () => {
            const selected = [cities[0]!, cities[1]!, cities[5]!]

            return {
                geo: geo({ right: 118 }),
                grid: {
                    left: 224,
                    right: 12,
                    top: 40,
                    bottom: 26,
                },
                xAxis: {
                    type: 'value',
                    show: false,
                },
                yAxis: {
                    type: 'category',
                    data: selected.map(city => city.name),
                    axisLabel: {
                        inside: true,
                        fontSize: 10,
                        color: '#101828',
                    },
                    axisTick: { show: false },
                    z: 10,
                },
                series: [
                    polygonOnMap([[111, 28], [128, 28], [128, 48], [111, 48]]),
                    {
                        type: 'scatter',
                        coordinateSystem: 'geo',
                        symbolSize: 9,
                        data: cities.map(
                            city => ({
                                ...city,
                                itemStyle: { color: selected.includes(city) ? highlight : muted },
                            }),
                        ),
                    },
                    {
                        type: 'bar',
                        itemStyle: { color: '#f7b0b0' },
                        data: selected.map(city => city.value[2]!),
                    },
                ] as Series,
            }
        },
    },
    'scatter-weibo': {
        caption: 'dense check-in points on a dark schematic map',
        option: () => ({
            backgroundColor: '#101828',
            geo: darkGeo(),
            series: cities.slice(0, 5).map(
                (city, i) => ({
                    type: 'scatter' as const,
                    coordinateSystem: 'geo' as const,
                    symbolSize: 2.5,
                    itemStyle: { color: ['#fdb022', '#fec84b', '#7cd4fd'][i % 3] },
                    data: cloud(
                        60,
                        i * 500 + 17,
                        [city.value[0]!, city.value[1]!],
                        9,
                    ),
                }),
            ),
        }),
    },
    'doc-example/aria-decal': {
        caption: 'grouped bars told apart by decal patterns',
        option: () => plot(
            [online, retail, partner].map(
                (data, i) => ({
                    type: 'bar' as const,
                    name: ['Online', 'Retail', 'Partner'][i],
                    data,
                }),
            ),
            {
                aria: decals,
                legend: { top: 6 },
            },
        ),
    },
    'doc-example/aria-decal-newspaper': {
        caption: 'a black and white newspaper pie with decal patterns',
        option: () => pie(
            {
                itemStyle: {
                    borderColor: '#1f1f1f',
                    borderWidth: 1.5,
                },
                label: {
                    fontFamily: 'serif',
                    color: '#1f1f1f',
                },
            },
            {
                backgroundColor: '#f7f3e8',
                color: ['#f7f3e8', '#d6d1c4', '#b8b3a6', '#99948a'],
                aria: decals,
                title: {
                    ...heading('THE DAILY CHART'),
                    textStyle: {
                        fontFamily: 'serif',
                        fontSize: 16,
                        color: '#1f1f1f',
                    },
                },
            },
        ),
    },
    'doc-example/aria-decal-simple': {
        caption: 'a pie with default decal patterns',
        option: () => pie({}, { aria: decals }),
    },
    'doc-example/aria-pie': {
        caption: 'a labeled pie of traffic sources described for screen readers',
        option: () => pie({ label: { formatter: '{b}: {d}%' } }, { title: heading('Traffic sources') }),
    },
    'doc-example/axis-label-align-min-max': {
        caption: 'first and last axis labels aligned with the plot edges',
        option: () => plot(
            [{
                type: 'line',
                data: online,
            }],
            {
                xAxis: {
                    type: 'category',
                    boundaryGap: false,
                    data: ['1 January', '2', '3', '4', '5 January'],
                    axisLabel: {
                        interval: 0,
                        alignMinLabel: 'left',
                        alignMaxLabel: 'right',
                    },
                    splitLine: { show: true },
                },
            },
        ),
    },
    'doc-example/axisPointer-handle-image': {
        caption: 'an area chart with a draggable axis pointer handle',
        option: () => plot(
            [{
                type: 'line',
                smooth: true,
                areaStyle: { opacity: 0.25 },
                data: online,
            }],
            {
                grid: {
                    top: 40,
                    right: 18,
                    bottom: 70,
                    left: 38,
                },
                xAxis: {
                    type: 'category',
                    boundaryGap: false,
                    data: days,
                    axisPointer: {
                        show: true,
                        value: 'Thu',
                        status: 'show',
                        lineStyle: {
                            color: highlight,
                            width: 2,
                        },
                        label: { show: true },
                        handle: {
                            show: true,
                            size: 28,
                            margin: 46,
                            color: highlight,
                        },
                    },
                },
            },
        ),
    },
    'doc-example/bar-dataZoom-filterMode': {
        caption: 'bars zoomed by horizontal and vertical sliders',
        option: () => plot(
            [{
                type: 'bar',
                data: Array.from({ length: 20 }, (_, i) => Math.round(20 + noise(i) * 80)),
            }],
            {
                xAxis: {
                    type: 'category',
                    data: Array.from({ length: 20 }, (_, i) => `${i + 1}`),
                },
                dataZoom: [
                    {
                        ...horizontalSlider,
                        filterMode: 'filter',
                    },
                    {
                        ...verticalSlider,
                        filterMode: 'empty',
                    },
                ],
                grid: {
                    top: 32,
                    right: 44,
                    bottom: 56,
                    left: 38,
                },
            },
        ),
    },
    'doc-example/bar-large': {
        caption: 'several hundred bars drawn in large mode',
        option: () => plot(
            [{
                type: 'bar',
                large: true,
                largeThreshold: 100,
                data: Array.from({ length: 300 }, (_, i) => 45 + Math.sin(i / 22) * 25 + noise(i) * 30),
            }],
            {
                xAxis: {
                    type: 'category',
                    data: Array.from({ length: 300 }, (_, i) => `${i}`),
                },
            },
        ),
    },
    'doc-example/bar-media-timeline': {
        caption: 'bars that change with a timeline',
        option: () => plot(
            [{
                type: 'bar',
                colorBy: 'data',
                data: online,
            }],
            {
                timeline,
                grid: timelineGrid,
                options: years.map(
                    (year, i) => ({
                        title: heading(`Orders in ${year}`),
                        series: [{ data: online.map(value => value + i * 4) }],
                    }),
                ),
            },
        ),
    },
    'doc-example/barGrid-barGap': {
        caption: 'grouped bars with a set gap between bars and categories',
        option: () => plot([
            {
                type: 'bar',
                barGap: '25%',
                barCategoryGap: '40%',
                data: online,
            },
            {
                type: 'bar',
                data: retail,
            },
        ]),
    },
    'doc-example/candlestick-axisPointer': {
        caption: 'candlesticks and volume with linked axis pointers',
        option: () => ({
            axisPointer: { link: [{ xAxisIndex: 'all' }] },
            grid: [
                {
                    left: 38,
                    right: 18,
                    top: 24,
                    height: 112,
                },
                {
                    left: 38,
                    right: 18,
                    top: 158,
                    height: 46,
                },
            ],
            xAxis: [0, 1].map(
                gridIndex => ({
                    type: 'category' as const,
                    gridIndex,
                    data: days,
                    axisLabel: { show: gridIndex === 1 },
                    axisPointer: {
                        show: true,
                        value: 'Wed',
                        status: 'show' as const,
                        lineStyle: { color: '#475467' },
                        label: { show: gridIndex === 1 },
                    },
                }),
            ),
            yAxis: [0, 1].map(
                gridIndex => ({
                    type: 'value' as const,
                    gridIndex,
                    scale: gridIndex === 0,
                    splitNumber: 2,
                }),
            ),
            series: [
                {
                    type: 'candlestick',
                    data: [[20, 25, 18, 27], [25, 23, 21, 28], [23, 30, 22, 32], [30, 27, 25, 33], [27, 34, 26, 35]],
                },
                {
                    type: 'bar',
                    xAxisIndex: 1,
                    yAxisIndex: 1,
                    itemStyle: { color: muted },
                    data: retail,
                },
            ],
        }),
    },
    'doc-example/canvas-vs-svg': {
        caption: 'the same chart beside itself for the Canvas and SVG renderers, titled in Chinese',
        option: () => twoRenderers('渲染器对比', ['Canvas', 'SVG']),
    },
    'doc-example/canvas-vs-svg-en': {
        caption: 'the same chart beside itself for the Canvas and SVG renderers',
        option: () => twoRenderers('Renderer comparison', ['Canvas', 'SVG']),
    },
    'doc-example/custom-transition-simple': {
        caption: 'custom shapes shown at the start and end of a transition',
        option: () => plot(
            [{
                type: 'custom',
                data: [[10, 30, 0.25], [32, 48, 0.5], [54, 64, 0.75], [78, 78, 1]],
                renderItem: (_params, api) => {
                    const [x, y] = api.coord([api.value(0), api.value(1)])

                    return {
                        type: 'rect',
                        shape: {
                            x: x! - 16,
                            y: y! - 16,
                            width: 32,
                            height: 32,
                            r: 5,
                        },
                        style: {
                            fill: accent,
                            opacity: Number(
                                api.value(2),
                            ),
                        },
                    }
                },
            }],
            numericAxes,
        ),
    },
    'doc-example/data-transform-multiple-sort-bar': {
        caption: 'bars sorted by several fields with a dataset transform',
        option: () => plot(
            [{
                type: 'bar',
                datasetIndex: 1,
                encode: {
                    x: 'product',
                    y: 'amount',
                },
                colorBy: 'data',
            }],
            {
                title: heading('Sorted by group, then amount'),
                dataset: [
                    { source: [
                        ['product', 'group', 'amount'],
                        ['Tea', 'Hot', 32],
                        ['Juice', 'Cold', 45],
                        ['Coffee', 'Hot', 74],
                        ['Soda', 'Cold', 61],
                        ['Cocoa', 'Hot', 58],
                    ] },
                    { transform: {
                        type: 'sort',
                        config: [
                            {
                                dimension: 'group',
                                order: 'asc',
                            },
                            {
                                dimension: 'amount',
                                order: 'desc',
                            },
                        ],
                    } },
                ],
                xAxis: {
                    type: 'category',
                    axisLabel: { interval: 0 },
                },
            },
        ),
    },
    'doc-example/dataset-encode-simple0': {
        caption: 'horizontal bars mapped from named dataset columns',
        option: () => ({
            dataset: { source: productRows },
            grid: {
                top: 32,
                right: 18,
                bottom: 28,
                left: 56,
            },
            xAxis: {
                type: 'value',
                splitNumber: 3,
            },
            yAxis: { type: 'category' },
            series: [{
                type: 'bar',
                encode: {
                    x: 'amount',
                    y: 'product',
                },
            }],
        }),
    },
    'doc-example/geo-roam-indicator': {
        caption: 'a schematic map with its pan and zoom area outlined',
        option: () => ({
            geo: geo({
                roam: true,
                left: 62,
                right: 62,
                top: 56,
                bottom: 44,
            }),
            graphic: [dashedFrame(
                40,
                40,
                240,
                172,
            )],
        }),
    },
    'doc-example/geo-svg-label-basic': {
        caption: 'an SVG floor plan with a label in every room',
        option: () => floor({
            label: {
                show: true,
                color: '#344054',
            },
        }),
    },
    'doc-example/geo-svg-layout-basic': {
        caption: 'an SVG floor plan placed inside a layout box',
        option: () => ({
            ...floor({
                left: 90,
                right: 40,
                top: 70,
                bottom: 40,
            }),
            graphic: [dashedFrame(
                40,
                40,
                240,
                172,
            )],
        }),
    },
    'doc-example/geo-svg-named-basic': {
        caption: 'an SVG floor plan with one named room colored',
        option: () => floor({
            regions: [{
                name: 'Kitchen',
                itemStyle: { color: highlight },
                label: {
                    show: true,
                    color: '#ffffff',
                },
            }],
        }),
    },
    'doc-example/getting-started': {
        caption: 'a first bar chart with a title and a legend',
        option: () => plot(
            [{
                type: 'bar',
                name: 'Sales',
                data: online,
            }],
            {
                title: heading('Getting started'),
                legend: { top: 28 },
                grid: {
                    top: 62,
                    right: 18,
                    bottom: 28,
                    left: 38,
                },
                xAxis: {
                    type: 'category',
                    data: ['Shirts', 'Coats', 'Socks', 'Hats', 'Shoes'],
                    axisLabel: { interval: 0 },
                },
            },
        ),
    },
    'doc-example/graph-roam-indicator': {
        caption: 'a network with its pan and zoom area outlined',
        option: () => ({
            series: [{
                type: 'graph',
                layout: 'none',
                roam: true,
                left: 76,
                right: 76,
                top: 74,
                bottom: 62,
                symbolSize: 20,
                data: connectedNodes,
                links: connections,
            }],
            graphic: [dashedFrame(
                40,
                40,
                240,
                172,
            )],
        }),
    },
    'doc-example/graphic-bounding': {
        caption: 'graphic elements beside the boxes used to position them',
        option: () => ({
            graphic: [
                {
                    type: 'rect',
                    left: 40,
                    top: 66,
                    rotation: Math.PI / 6,
                    shape: {
                        width: 76,
                        height: 60,
                    },
                    style: { fill: accent },
                },
                dashedFrame(
                    40,
                    66,
                    96,
                    90,
                ),
                {
                    type: 'circle',
                    left: 192,
                    top: 66,
                    shape: { r: 45 },
                    style: { fill: '#91cc75' },
                },
                dashedFrame(
                    192,
                    66,
                    90,
                    90,
                ),
            ],
        }),
    },
    'doc-example/grid-outerBounds': {
        caption: 'a bar chart whose labels stay inside an outer boundary',
        option: () => ({
            grid: {
                left: 30,
                right: 30,
                top: 40,
                bottom: 30,
                outerBounds: {
                    left: 30,
                    right: 30,
                    top: 40,
                    bottom: 30,
                },
            },
            xAxis: {
                type: 'value',
                splitNumber: 3,
            },
            yAxis: {
                type: 'category',
                data: ['Long category name', 'Another long name', 'Short'],
            },
            series: [{
                type: 'bar',
                data: [18, 32, 24],
            }],
            graphic: [dashedFrame(
                30,
                40,
                260,
                170,
            )],
        }),
    },
    'doc-example/label-position': {
        caption: 'label positions around and inside a shape',
        option: () => {
            const positions = ['top', 'left', 'right', 'bottom', 'inside', 'insideTop', 'insideLeft', 'insideRight', 'insideBottom'] as const

            return plot(
                [{
                    type: 'scatter',
                    symbol: 'rect',
                    symbolSize: [62, 34],
                    itemStyle: {
                        color: '#dbe4ff',
                        borderColor: accent,
                    },
                    data: positions.map(
                        (position, i) => ({
                            value: [(i % 3) + 0.5, 2.5 - Math.floor(i / 3)],
                            label: {
                                show: true,
                                position,
                                formatter: position,
                                fontSize: 10,
                                color: '#1d2939',
                            },
                        }),
                    ),
                }],
                {
                    grid: {
                        left: 10,
                        right: 10,
                        top: 18,
                        bottom: 4,
                    },
                    xAxis: {
                        type: 'value',
                        show: false,
                        min: 0,
                        max: 3,
                    },
                    yAxis: {
                        type: 'value',
                        show: false,
                        min: 0,
                        max: 3,
                    },
                },
            )
        },
    },
    'doc-example/line-stack-tiled': {
        caption: 'stacked areas that tile the plot',
        option: () => plot(
            [online, retail, partner].map(
                (data, i) => ({
                    type: 'line' as const,
                    name: ['Online', 'Retail', 'Partner'][i],
                    stack: 'total',
                    areaStyle: { opacity: 0.75 },
                    showSymbol: false,
                    data,
                }),
            ),
            {
                legend: { top: 6 },
                xAxis: {
                    type: 'category',
                    boundaryGap: false,
                    data: days,
                },
            },
        ),
    },
    'doc-example/map-example': {
        caption: 'a schematic region map with labels',
        option: () => ({
            series: [{
                type: 'map',
                map: regionMap,
                left: 12,
                right: 12,
                top: 28,
                bottom: 14,
                label: {
                    show: true,
                    fontSize: 9,
                },
                itemStyle: {
                    areaColor: '#dbe4ff',
                    borderColor: accent,
                },
                data: regionValues,
            }],
        }),
    },
    'doc-example/map-visualMap-continuous': {
        caption: 'a schematic region map with a continuous color scale',
        option: () => map({
            ...continuousScale,
            calculable: true,
        }),
    },
    'doc-example/map-visualMap-continuous-text': {
        caption: 'a schematic region map with a scale labeled high and low',
        option: () => map({
            ...continuousScale,
            text: ['High', 'Low'],
        }),
    },
    'doc-example/map-visualMap-pieces': {
        caption: 'a schematic region map with custom value ranges',
        option: () => map({
            ...piecewiseScale,
            pieces: [
                {
                    lt: 30,
                    label: '< 30',
                },
                {
                    gte: 30,
                    lt: 70,
                    label: '30 to 70',
                },
                {
                    gte: 70,
                    label: '70 +',
                },
            ],
        }),
    },
    'doc-example/map-visualMap-piecewise-text': {
        caption: 'a schematic region map with color steps labeled high and low',
        option: () => map({
            ...piecewiseScale,
            min: 0,
            max: 100,
            splitNumber: 5,
            text: ['High', 'Low'],
        }),
    },
    'doc-example/matrix-graph-box': {
        caption: 'a network laid out in the cells of a matrix',
        option: () => ({
            matrix: {
                left: 16,
                right: 16,
                top: 28,
                bottom: 14,
                x: { data: ['Plan', 'Build', 'Ship'] },
                y: { data: ['Web', 'API', 'Data'] },
            },
            series: [{
                type: 'graph',
                coordinateSystem: 'matrix',
                symbolSize: 18,
                edgeSymbol: ['none', 'arrow'],
                edgeSymbolSize: 7,
                lineStyle: {
                    color: '#667085',
                    width: 1.5,
                },
                data: [
                    {
                        name: 'Design',
                        value: [0, 0],
                    },
                    {
                        name: 'Routes',
                        value: [1, 1],
                    },
                    {
                        name: 'Tables',
                        value: [1, 2],
                    },
                    {
                        name: 'Release',
                        value: [2, 0],
                    },
                ],
                links: [
                    {
                        source: 'Design',
                        target: 'Routes',
                    },
                    {
                        source: 'Tables',
                        target: 'Routes',
                    },
                    {
                        source: 'Routes',
                        target: 'Release',
                    },
                ],
            }],
        }),
    },
    'doc-example/mix-timeline-all': {
        caption: 'bars and a pie that share one timeline',
        option: () => plot(
            [
                {
                    type: 'bar',
                    data: online,
                },
                {
                    type: 'bar',
                    data: retail,
                },
                {
                    type: 'pie',
                    center: ['82%', '32%'],
                    radius: '26%',
                    label: { show: false },
                    data: shares,
                },
            ],
            {
                timeline,
                grid: {
                    ...timelineGrid,
                    right: 112,
                },
                options: years.map(
                    (year, i) => ({
                        title: heading(year),
                        series: [
                            { data: online.map(value => value + i * 3) },
                            { data: retail.map(value => value + i * 2) },
                            { data: shares },
                        ],
                    }),
                ),
            },
        ),
    },
    'doc-example/parallel-all': {
        caption: 'parallel coordinates across four measures',
        option: () => ({
            parallel: {
                left: 34,
                right: 34,
                top: 46,
                bottom: 24,
            },
            parallelAxis: ['Price', 'Weight', 'Score', 'Stock'].map(
                (name, dim) => ({
                    dim,
                    name,
                    min: 0,
                    max: 100,
                    splitNumber: 2,
                }),
            ),
            series: [accent, highlight].map(
                (color, group) => ({
                    type: 'parallel' as const,
                    lineStyle: {
                        color,
                        width: 1.5,
                        opacity: 0.6,
                    },
                    data: Array.from(
                        { length: 9 },
                        (_, i) => [0, 1, 2, 3].map(dim => (dim % 2 === group ? 55 : 8) + noise(i * 11 + dim + group * 200) * 36),
                    ),
                }),
            ),
        }),
    },
    'doc-example/pictorialBar-clip': {
        caption: 'pictorial bars clipped at their values over full outlines',
        option: () => {
            const values = [35, 60, 48, 82, 70]

            return plot(
                [
                    {
                        type: 'pictorialBar',
                        symbol: 'triangle',
                        symbolBoundingData: 100,
                        itemStyle: { color: '#e4e7ec' },
                        data: values.map(() => 100),
                    },
                    {
                        type: 'pictorialBar',
                        symbol: 'triangle',
                        symbolBoundingData: 100,
                        symbolClip: true,
                        z: 10,
                        data: values,
                    },
                ],
                {
                    yAxis: {
                        type: 'value',
                        max: 100,
                        splitNumber: 2,
                    },
                },
            )
        },
    },
    'doc-example/pictorialBar-graphicType': {
        caption: 'pictorial bars drawn with different symbols',
        option: () => pictorial(
            ['rect', 'roundRect', 'triangle', 'diamond', 'pin'].map(
                (symbol, i) => ({
                    value: 45 + i * 10,
                    symbol,
                }),
            ),
            { colorBy: 'data' },
        ),
    },
    'doc-example/pictorialBar-patternSize': {
        caption: 'pictorial bars filled with patterns of growing size',
        option: () => pictorial(
            [0.25, 0.4, 0.55, 0.7, 0.9].map(
                symbolSize => ({
                    value: 85,
                    itemStyle: {
                        color: '#a4bcfd',
                        decal: {
                            symbol: 'circle',
                            symbolSize,
                            color: '#3538cd',
                            dashArrayX: [[14, 14], [0, 14, 14, 0]],
                            dashArrayY: [14, 0],
                        },
                    },
                }),
            ),
            { symbol: 'rect' },
        ),
    },
    'doc-example/pictorialBar-position': {
        caption: 'symbols at the start, center and end of each bar',
        option: () => plot(
            [
                {
                    type: 'bar',
                    barWidth: 34,
                    itemStyle: { color: '#dbe4ff' },
                    data: [70, 88, 78],
                },
                {
                    type: 'pictorialBar',
                    symbol: 'circle',
                    symbolSize: 22,
                    z: 10,
                    itemStyle: { color: highlight },
                    data: [
                        {
                            value: 70,
                            symbolPosition: 'start',
                        },
                        {
                            value: 88,
                            symbolPosition: 'center',
                        },
                        {
                            value: 78,
                            symbolPosition: 'end',
                        },
                    ],
                },
            ],
            {
                xAxis: {
                    type: 'category',
                    data: ['start', 'center', 'end'],
                },
            },
        ),
    },
    'doc-example/pictorialBar-repeat': {
        caption: 'symbols repeated to show each value',
        option: () => pictorial(
            [42, 66, 54, 90, 72],
            {
                symbol: 'circle',
                symbolRepeat: true,
                symbolSize: 14,
                symbolMargin: 2,
                symbolClip: true,
            },
        ),
    },
    'doc-example/pictorialBar-repeatDirection': {
        caption: 'overlapping symbols stacked from the start and from the end',
        option: () => plot(
            [{
                type: 'pictorialBar',
                symbol: 'circle',
                symbolRepeat: true,
                symbolSize: 46,
                symbolMargin: '-30%',
                itemStyle: {
                    color: '#a4bcfd',
                    borderColor: '#3538cd',
                    borderWidth: 1.5,
                },
                data: (['start', 'end'] as const).map(
                    symbolRepeatDirection => ({
                        value: 90,
                        symbolRepeatDirection,
                    }),
                ),
            }],
            {
                xAxis: {
                    type: 'category',
                    data: ['start', 'end'],
                },
                yAxis: {
                    type: 'value',
                    max: 100,
                    splitNumber: 2,
                },
            },
        ),
    },
    'doc-example/pictorialBar-repeatLayout': {
        caption: 'repeated symbols with different spacing',
        option: () => pictorial(
            [0, 3, 6, 10, 15].map(
                symbolMargin => ({
                    value: 92,
                    symbolMargin,
                }),
            ),
            {
                symbol: 'rect',
                symbolRepeat: true,
                symbolSize: [26, 7],
            },
        ),
    },
    'doc-example/pictorialBar-symbolBoundingDataArray': {
        caption: 'positive and negative bars with separate symbol bounds',
        option: () => plot(
            [
                {
                    type: 'pictorialBar',
                    symbol: 'rect',
                    symbolRepeat: true,
                    symbolSize: [24, 6],
                    symbolMargin: 3,
                    symbolBoundingData: [-60, 90],
                    itemStyle: { color: '#e4e7ec' },
                    data: [70, -40, 55, -52, 82],
                },
                {
                    type: 'pictorialBar',
                    symbol: 'rect',
                    symbolRepeat: true,
                    symbolSize: [24, 6],
                    symbolMargin: 3,
                    symbolBoundingData: [-60, 90],
                    symbolClip: true,
                    z: 10,
                    data: [70, -40, 55, -52, 82],
                },
            ],
            {
                yAxis: {
                    type: 'value',
                    min: -60,
                    max: 90,
                    splitNumber: 3,
                },
            },
        ),
    },
    'doc-example/pictorialBar-symbolSize': {
        caption: 'symbols with different widths and heights',
        option: () => pictorial(
            [['30%', '100%'], ['60%', '100%'], ['100%', '100%'], ['100%', '60%'], ['100%', '30%']].map(
                symbolSize => ({
                    value: 85,
                    symbolSize,
                }),
            ),
            { symbol: 'diamond' },
        ),
    },
    'doc-example/pie-highlight': {
        caption: 'a pie with one slice raised and the others faded',
        option: () => pie({
            data: shares.map(
                (share, i) => ({
                    ...share,
                    itemStyle: i === 1
                        ? {
                            shadowBlur: 16,
                            shadowColor: 'rgba(16, 24, 40, 0.5)',
                        }
                        : { opacity: 0.35 },
                    label: { fontWeight: i === 1 ? 'bold' : 'normal' },
                }),
            ),
        }),
    },
    'doc-example/pie-label-bleedMargin': {
        caption: 'long pie labels cut before the chart edge',
        option: () => pie({
            radius: '44%',
            data: longShares,
            label: {
                alignTo: 'none',
                bleedMargin: 14,
                overflow: 'truncate',
            },
        }),
    },
    'doc-example/pie-label-distanceToLabelLine': {
        caption: 'pie labels set apart from their guide lines',
        option: () => pie({
            radius: '48%',
            label: { distanceToLabelLine: 14 },
            labelLine: {
                length: 10,
                length2: 14,
            },
        }),
    },
    'doc-example/pie-label-margin': {
        caption: 'pie labels aligned at a fixed distance from the edge',
        option: () => pie({
            radius: '44%',
            data: longShares,
            label: {
                alignTo: 'edge',
                edgeDistance: 12,
                width: 72,
                overflow: 'truncate',
            },
        }),
    },
    'doc-example/pie-media': {
        caption: 'two pies placed for a wide layout',
        option: () => ({
            legend: { bottom: 6 },
            series: [0, 1].map(
                i => ({
                    type: 'pie' as const,
                    radius: i ? ['22%', '42%'] : '42%',
                    center: [i ? '74%' : '26%', '48%'],
                    label: { show: false },
                    roseType: i ? 'area' as const : undefined,
                    data: shares,
                }),
            ),
        }),
    },
    'doc-example/polar-anticlockwise': {
        caption: 'polar bars that run counterclockwise',
        option: () => polar({ clockwise: false }, 'Counterclockwise'),
    },
    'doc-example/polar-end-angle': {
        caption: 'polar bars that stop at a set end angle',
        option: () => polar(
            {
                startAngle: 180,
                endAngle: 0,
            },
            'From 180° to 0°',
        ),
    },
    'doc-example/polar-start-angle': {
        caption: 'polar bars that begin at a set start angle',
        option: () => polar({ startAngle: 30 }, 'Starting at 30°'),
    },
    'doc-example/radar': {
        caption: 'two profiles on a radar chart',
        option: () => ({
            radar: {
                center: ['50%', '55%'],
                radius: '62%',
                indicator: ['Speed', 'Cost', 'Scope', 'Quality', 'Reach'].map(
                    name => ({
                        name,
                        max: 100,
                    }),
                ),
            },
            series: [{
                type: 'radar',
                areaStyle: { opacity: 0.2 },
                data: [
                    {
                        name: 'Planned',
                        value: [80, 60, 72, 90, 55],
                    },
                    {
                        name: 'Actual',
                        value: [62, 78, 58, 74, 84],
                    },
                ],
            }],
        }),
    },
    'doc-example/scatter-dataZoom-all': {
        caption: 'a scatter plot with sliders on both axes and a legend',
        option: () => ({
            ...zoomScatter([horizontalSlider, verticalSlider], 44),
            legend: { top: 4 },
        }),
    },
    'doc-example/scatter-jitter-avoidOverlap': {
        caption: 'points spread sideways so they do not overlap',
        option: () => plot(
            [{
                type: 'scatter',
                symbolSize: 7,
                data: Array.from({ length: 105 }, (_, i) => [i % 3, 50 + (noise(i) + noise(i + 400) - 1) * 45]),
            }],
            {
                xAxis: {
                    type: 'category',
                    data: ['A', 'B', 'C'],
                    jitter: 60,
                    jitterOverlap: false,
                },
                yAxis: {
                    type: 'value',
                    min: 0,
                    max: 100,
                    splitNumber: 4,
                },
            },
        ),
    },
    'doc-example/scatter-tutorial-dataZoom-1': {
        caption: 'a scatter plot with one horizontal zoom slider',
        option: () => zoomScatter([horizontalSlider]),
    },
    'doc-example/scatter-tutorial-dataZoom-2': {
        caption: 'a scatter plot zoomed by a slider or inside the plot',
        option: () => zoomScatter([
            {
                ...horizontalSlider,
                start: 35,
                end: 65,
            },
            {
                type: 'inside',
                xAxisIndex: 0,
                start: 35,
                end: 65,
            },
        ]),
    },
    'doc-example/scatter-tutorial-dataZoom-3': {
        caption: 'a scatter plot zoomed on both axes',
        option: () => zoomScatter([horizontalSlider, verticalSlider], 44),
    },
    'doc-example/scatter-visualMap-categories': {
        caption: 'points colored by category',
        option: () => plot(
            [{
                type: 'scatter',
                symbolSize: 9,
                data: ['Low', 'Medium', 'High'].flatMap(
                    (level, i) => cloud(
                        22,
                        i * 300 + 5,
                        [26 + i * 24, 28 + i * 22],
                        26,
                    ).map(point => [...point, level]),
                ),
            }],
            {
                ...numericAxes,
                visualMap: {
                    type: 'piecewise',
                    dimension: 2,
                    categories: ['Low', 'Medium', 'High'],
                    orient: 'horizontal',
                    left: 'center',
                    top: 4,
                    inRange: { color: [accent, '#fac858', highlight] },
                },
            },
        ),
    },
    'doc-example/scatter-visualMap-piecewise': {
        caption: 'points colored by value range',
        option: () => plot(
            [{
                type: 'scatter',
                symbolSize: 9,
                data: cloud(
                    70,
                    41,
                    [50, 50],
                    48,
                ),
            }],
            {
                ...numericAxes,
                visualMap: {
                    type: 'piecewise',
                    dimension: 1,
                    min: 0,
                    max: 100,
                    splitNumber: 4,
                    orient: 'horizontal',
                    left: 'center',
                    top: 4,
                    itemWidth: 12,
                    itemGap: 5,
                    textStyle: { fontSize: 10 },
                    inRange: { color: ['#7cd4fd', '#2e90fa', '#1849a9'] },
                },
            },
        ),
    },
    'doc-example/sunburst-color': {
        caption: 'a sunburst with a color set for each branch',
        option: () => sunburst(
            produce.map(
                (node, i) => ({
                    ...node,
                    itemStyle: { color: i ? '#fac858' : '#91cc75' },
                }),
            ),
            {
                itemStyle: {
                    borderColor: '#ffffff',
                    borderWidth: 2,
                },
            },
        ),
    },
    'doc-example/sunburst-highlight-ancestor': {
        caption: 'a sunburst with one item and its ancestors highlighted',
        option: () => sunburst(
            highlightBranch(
                produce,
                new Set([
                    'Fruit',
                    'Citrus',
                    'Lemon',
                ]),
            ),
        ),
    },
    'doc-example/sunburst-highlight-descendant': {
        caption: 'a sunburst with one item and its descendants highlighted',
        option: () => sunburst(
            highlightBranch(
                produce,
                new Set([
                    'Citrus',
                    'Lemon',
                    'Lime',
                ]),
            ),
        ),
    },
    'doc-example/sunburst-label-align': {
        caption: 'a sunburst with a different label alignment in each ring',
        option: () => sunburst(
            produce,
            {
                levels: [
                    {},
                    { label: { align: 'left' } },
                    { label: { align: 'center' } },
                    { label: { align: 'right' } },
                ],
            },
        ),
    },
    'doc-example/sunburst-simple': {
        caption: 'a sunburst of nested groups',
        option: () => sunburst(),
    },
    'doc-example/text-block-fragment': {
        caption: 'a text block built from separately styled fragments',
        option: () => richText(
            '{title|Weather report}\n{plain|Sunny with a} {badge|light breeze}\n{note|Updated this morning}',
            {
                title: {
                    fontSize: 20,
                    fontWeight: 'bold',
                    lineHeight: 34,
                },
                plain: {
                    fontSize: 14,
                    lineHeight: 28,
                },
                badge: {
                    fontSize: 13,
                    fill: '#ffffff',
                    backgroundColor: accent,
                    borderRadius: 4,
                    padding: [4, 7],
                },
                note: {
                    fontSize: 12,
                    fill: '#667085',
                    lineHeight: 26,
                },
            },
        ),
    },
    'doc-example/text-fregment-align': {
        caption: 'text fragments aligned left, center and right on each line',
        option: () => {
            const fragment = {
                width: 62,
                padding: [6, 4],
                backgroundColor: '#dbe4ff',
                lineHeight: 36,
            }

            return richText(
                ['Left', 'Tea', 'Milk'].map((text, i) => `{l|${text}}{c|${['Center', 'Hot', 'Cold'][i]}}{r|${['Right', '12', '8'][i]}}`).join('\n'),
                {
                    l: {
                        ...fragment,
                        align: 'left',
                    },
                    c: {
                        ...fragment,
                        align: 'center',
                        backgroundColor: '#eef4ff',
                    },
                    r: {
                        ...fragment,
                        align: 'right',
                    },
                },
            )
        },
    },
    'doc-example/text-options': {
        caption: 'a text block with a border, padding, shadow and rotation',
        option: () => {
            const { graphic } = richText(
                'Styled text block',
                {},
                {
                    fontSize: 20,
                    fontWeight: 'bold',
                    fill: '#ffffff',
                    backgroundColor: accent,
                    borderColor: '#29407f',
                    borderWidth: 3,
                    borderRadius: 10,
                    padding: [16, 22],
                    shadowColor: 'rgba(16, 24, 40, 0.35)',
                    shadowBlur: 10,
                    shadowOffsetY: 5,
                },
            )

            return {
                graphic: (graphic as Record<string, unknown>[]).map(
                    element => ({
                        ...element,
                        rotation: Math.PI / 16,
                    }),
                ) as EChartsOption['graphic'],
            }
        },
    },
    'doc-example/timeline-dynamic-series': {
        caption: 'a timeline step that adds another series',
        option: () => plot(
            [],
            {
                timeline,
                grid: timelineGrid,
                options: years.map(
                    (year, i) => ({
                        title: heading(`${year}: ${i + 1} series`),
                        series: [online, retail, partner].slice(0, i + 1).map(
                            data => ({
                                type: 'line' as const,
                                data,
                            }),
                        ),
                    }),
                ),
            },
        ),
    },
    'doc-example/title-block': {
        caption: 'a title and subtitle styled as a block above a chart',
        option: () => plot(
            [{
                type: 'bar',
                data: online,
            }],
            {
                title: {
                    text: 'Weekly orders',
                    subtext: 'All channels',
                    left: 'center',
                    top: 18,
                    padding: [8, 20],
                    backgroundColor: '#eef4ff',
                    borderColor: accent,
                    borderWidth: 1,
                    borderRadius: 6,
                    textStyle: { fontSize: 16 },
                },
                grid: {
                    top: 92,
                    right: 18,
                    bottom: 28,
                    left: 38,
                },
            },
        ),
    },
    'doc-example/treemap-borderColor': {
        caption: 'a treemap with a different border color at each level',
        option: () => ({
            series: [{
                type: 'treemap',
                left: 12,
                right: 12,
                top: 24,
                bottom: 12,
                roam: false,
                nodeClick: false,
                breadcrumb: { show: false },
                levels: [
                    {
                        itemStyle: {
                            borderColor: '#344054',
                            borderWidth: 4,
                            gapWidth: 4,
                        },
                    },
                    {
                        itemStyle: {
                            borderColor: '#98a2b3',
                            borderWidth: 4,
                            gapWidth: 3,
                        },
                    },
                    {
                        itemStyle: {
                            borderColor: '#e4e7ec',
                            borderWidth: 2,
                            gapWidth: 2,
                        },
                    },
                ],
                data: produce,
            }],
        }),
    },
    'doc-example/tutorial-async': {
        caption: 'a bar chart filled after its data arrives',
        option: () => plot(
            [{
                type: 'bar',
                name: 'Sales',
                data: retail,
            }],
            { title: heading('Data loaded later') },
        ),
    },
    'doc-example/tutorial-dynamic-data': {
        caption: 'a running line with its newest value marked',
        option: () => {
            const points = Array.from({ length: 40 }, (_, i) => [i, 45 + Math.sin(i / 5) * 18 + noise(i) * 14])

            return plot(
                [{
                    type: 'line',
                    showSymbol: false,
                    areaStyle: { opacity: 0.2 },
                    data: points,
                    markPoint: {
                        symbol: 'circle',
                        symbolSize: 12,
                        itemStyle: { color: highlight },
                        label: { show: false },
                        data: [{
                            name: 'Newest value',
                            coord: points.at(-1)!,
                        }],
                    },
                }],
                {
                    title: heading('Live readings'),
                    xAxis: {
                        type: 'value',
                        min: 0,
                        max: 44,
                        splitLine: { show: false },
                    },
                },
            )
        },
    },
    'doc-example/tutorial-loading': {
        caption: 'a loading indicator over a chart that is waiting for data',
        option: () => plot(
            [{
                type: 'bar',
                itemStyle: { color: outline },
                data: online,
            }],
            {
                graphic: [
                    {
                        type: 'rect',
                        left: 0,
                        top: 0,
                        z: 100,
                        shape: stage,
                        style: { fill: 'rgba(255, 255, 255, 0.7)' },
                    },
                    {
                        type: 'arc',
                        left: 'center',
                        top: 84,
                        z: 101,
                        shape: {
                            r: 18,
                            startAngle: 0,
                            endAngle: Math.PI * 1.5,
                        },
                        style: {
                            fill: 'none',
                            stroke: accent,
                            lineWidth: 5,
                        },
                    },
                    {
                        type: 'text',
                        left: 'center',
                        top: 136,
                        z: 101,
                        style: {
                            text: 'Loading',
                            fontSize: 15,
                            fill: '#344054',
                        },
                    },
                ],
            },
        ),
    },
    'doc-example/tutorial-styling-step0': {
        caption: 'the styling tutorial pie before any styling',
        option: () => styledPie(0),
    },
    'doc-example/tutorial-styling-step1': {
        caption: 'the styling tutorial pie as a rose chart',
        option: () => styledPie(1),
    },
    'doc-example/tutorial-styling-step2': {
        caption: 'the styling tutorial rose chart with a shadow',
        option: () => styledPie(2),
    },
    'doc-example/tutorial-styling-step3': {
        caption: 'the styling tutorial rose chart on a dark background',
        option: () => styledPie(3),
    },
    'doc-example/tutorial-styling-step4': {
        caption: 'the styling tutorial rose chart with curved label lines',
        option: () => styledPie(4),
    },
    'doc-example/tutorial-styling-step5': {
        caption: 'the styling tutorial rose chart in shades of one color',
        option: () => styledPie(5),
    },
    'doc-example/value-animation-simple': {
        caption: 'horizontal bars with value labels that count up',
        option: () => ({
            grid: {
                top: 32,
                right: 44,
                bottom: 28,
                left: 42,
            },
            xAxis: {
                type: 'value',
                splitNumber: 3,
            },
            yAxis: {
                type: 'category',
                inverse: true,
                data: days,
            },
            series: [{
                type: 'bar',
                realtimeSort: false,
                colorBy: 'data',
                label: {
                    show: true,
                    position: 'right',
                    valueAnimation: true,
                },
                data: online.toSorted((first, second) => second - first),
            }],
        }),
    },
}

// =============================================================================
// PREVIEW
// =============================================================================

const frameStyle = {
    position: 'relative',
    display: 'block',
    width: '100%',
    height: '100%',
    overflow: 'hidden',
    background: 'white',
}
const imageStyle = {
    display: 'block',
    width: '100%',
    height: '100%',
    objectFit: 'contain',
}
const badgeStyle = {
    position: 'absolute',
    top: '3px',
    left: '3px',
    padding: '1px 4px',
    borderRadius: '3px',
    background: 'rgba(255, 255, 255, 0.9)',
    color: '#475467',
    fontSize: '10px',
    lineHeight: '1.3',
}
const failureStyle = {
    display: 'grid',
    placeItems: 'center',
    height: '100%',
    padding: '8px',
    color: '#475467',
    fontSize: '12px',
    textAlign: 'center',
}

const findSample = (id: string): Sample | undefined => (Object.hasOwn(samples, id) ? samples[id] : undefined)

// Draws the chart once and returns its SVG markup. The page shows the markup as
// an image, so it keeps no live charts and scales like the thumbnails beside it.
export const renderSamplePreview = async (id: string): Promise<string> => {
    const sample = findSample(id)

    if (!sample)
        throw new Error(`No sample preview for ${id}`)

    const {
        getMap,
        init,
        registerMap,
    } = await import('echarts')

    if (!getMap(regionMap)) {
        registerMap(floorMap, { svg: floorPlan })
        registerMap(regionMap, sampleRegions as Parameters<typeof registerMap>[1])
    }

    const chart = init(
        null,
        undefined,
        {
            renderer: 'svg',
            ssr: true,
            ...stage,
        },
    )

    try {
        chart.setOption({
            backgroundColor: '#ffffff',
            ...sample.option(),
            animation: false,
        })

        return chart.renderToSVGString()
    } finally {
        chart.dispose()
    }
}

class SamplePreview {
    private readonly root: HTMLElement
    private stopWaiting: (() => void) | null = null
    private closed = false

    constructor(
        host: HTMLElement,
        private readonly id: string,
    ) {
        const sample = findSample(id)
        this.root = html`
            <span
                className="chart-sample-preview"
                role="img"
                aria-label=${sample ? `Representative sample: ${sample.caption}` : 'Sample preview unavailable'}
                style=${frameStyle}
            ></span>
        ` as HTMLElement
        host.append(this.root)

        if (!sample) {
            this.showFailure()

            return
        }

        this.stopWaiting = whenNearViewport(this.root, () => void this.draw())
    }

    private async draw(): Promise<void> {
        try {
            const markup = await renderSamplePreview(this.id)

            if (this.closed)
                return

            const source = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`

            this.root.replaceChildren(
                html`
                    <img
                        alt=""
                        decoding="async"
                        src=${source}
                        style=${imageStyle}
                    />
                ` as HTMLElement,
                html`
                    <span
                        aria-hidden="true"
                        style=${badgeStyle}
                    >Sample</span>
                ` as HTMLElement,
            )
        } catch {
            if (!this.closed)
                this.showFailure()
        }
    }

    private showFailure(): void {
        this.root.setAttribute('aria-label', 'Sample preview unavailable')
        this.root.replaceChildren(html`<span style=${failureStyle}>Sample preview unavailable</span>` as HTMLElement)
    }

    destroy = (): void => {
        this.closed = true
        this.stopWaiting?.()
        this.root.remove()
    }
}

// Every catalog example without a synced thumbnail has an entry here.
export const samplePreviewIds: readonly string[] = Object.keys(samples)

export const mountSamplePreview = (
    host: HTMLElement,
    id: string,
): (() => void) => new SamplePreview(host, id).destroy
