import { barExampleDetails } from './bar.ts'
import { documentationExampleDetails } from './documentation.ts'
import {
    barGlExampleDetails,
    flowGlExampleDetails,
    geographyGlExampleDetails,
    globeExampleDetails,
    graphGlExampleDetails,
    routeGlExampleDetails,
    scatterGlExampleDetails,
    surfaceExampleDetails,
} from './gl.ts'
import { lineExampleDetails } from './line.ts'
import { mapExampleDetails } from './map.ts'
import {
    funnelExampleDetails,
    gaugeExampleDetails,
    pieExampleDetails,
    sunburstExampleDetails,
    treemapExampleDetails,
} from './proportion.ts'
import {
    boxplotExampleDetails,
    heatmapExampleDetails,
    parallelExampleDetails,
    radarExampleDetails,
    scatterExampleDetails,
} from './statistics.ts'
import {
    chordExampleDetails,
    datasetExampleDetails,
    graphExampleDetails,
    matrixExampleDetails,
    sankeyExampleDetails,
    treeExampleDetails,
} from './structure.ts'
import {
    calendarExampleDetails,
    candlestickExampleDetails,
    customExampleDetails,
    graphicExampleDetails,
    pictorialBarExampleDetails,
    themeRiverExampleDetails,
} from './time.ts'
import {
    type ChartExampleDetail,
} from './detail.ts'

// Lixpi writes this guidance and its sample rows for every indexed Apache
// example, keyed by example ID. Samples show the data shape and are not real
// measurements unless the entry says so.
export const chartExampleDetails: Record<string, ChartExampleDetail> = {
    ...lineExampleDetails,
    ...barExampleDetails,
    ...pieExampleDetails,
    ...sunburstExampleDetails,
    ...treemapExampleDetails,
    ...funnelExampleDetails,
    ...gaugeExampleDetails,
    ...scatterExampleDetails,
    ...heatmapExampleDetails,
    ...boxplotExampleDetails,
    ...radarExampleDetails,
    ...parallelExampleDetails,
    ...candlestickExampleDetails,
    ...calendarExampleDetails,
    ...themeRiverExampleDetails,
    ...pictorialBarExampleDetails,
    ...customExampleDetails,
    ...graphicExampleDetails,
    ...graphExampleDetails,
    ...sankeyExampleDetails,
    ...chordExampleDetails,
    ...treeExampleDetails,
    ...datasetExampleDetails,
    ...matrixExampleDetails,
    ...mapExampleDetails,
    ...barGlExampleDetails,
    ...globeExampleDetails,
    ...surfaceExampleDetails,
    ...routeGlExampleDetails,
    ...flowGlExampleDetails,
    ...graphGlExampleDetails,
    ...geographyGlExampleDetails,
    ...scatterGlExampleDetails,
    ...documentationExampleDetails,
}
