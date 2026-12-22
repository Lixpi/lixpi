import { select } from 'd3-selection'
import {
    type CompositionSeriesPoint,
} from '@lixpi/svg-shapes-library/compositions'

export const compositionChartSize = {
    width: 240,
    height: 96,
} as const

type ChartGeometry = {
    baseline: number
    points: {
        x: number
        y: number
    }[]
    barWidth: number
}

// The value axis always includes zero, so bar lengths stay comparable.
export const compositionChartGeometry = (points: readonly CompositionSeriesPoint[]): ChartGeometry => {
    const inset = 4
    const width = compositionChartSize.width - inset * 2
    const height = compositionChartSize.height - inset * 2
    const values = points.map(point => point.value)
    const top = Math.max(0, ...values)
    const bottom = Math.min(0, ...values)
    const span = top - bottom || 1
    const step = width / Math.max(points.length, 1)
    const position = (value: number): number => inset + ((top - value) / span) * height

    return {
        baseline: position(0),
        barWidth: step * 0.7,
        points: points.map(
            (point, index) => ({
                x: inset + step * (index + 0.5),
                y: position(point.value),
            }),
        ),
    }
}

export const drawCompositionChart = (
    host: HTMLElement,
    options: {
        kind: 'bar' | 'line'
        label: string
        points: readonly CompositionSeriesPoint[]
    },
): void => {
    const {
        baseline,
        barWidth,
        points,
    } = compositionChartGeometry(options.points)
    host.replaceChildren()
    const svg = select(host)
        .append('svg')
        .attr('class', 'ui-composition-chart-plot')
        .attr('role', 'img')
        .attr('aria-label', `${options.label}. ${options.points.map(point => `${point.label}: ${point.value}`).join(', ')}`)
        .attr('viewBox', `0 0 ${compositionChartSize.width} ${compositionChartSize.height}`)
    svg
        .append('line')
        .attr('class', 'ui-composition-chart-baseline')
        .attr('x1', 0)
        .attr('x2', compositionChartSize.width)
        .attr('y1', baseline)
        .attr('y2', baseline)

    if (options.kind === 'line') {
        svg
            .append('polyline')
            .attr('class', 'ui-composition-chart-line')
            .attr(
                'points',
                points.map(point => `${point.x},${point.y}`).join(' '),
            )

        return
    }

    for (const point of points)
        svg
            .append('rect')
            .attr('class', 'ui-composition-chart-bar')
            .attr('x', point.x - barWidth / 2)
            .attr(
                'y',
                Math.min(point.y, baseline),
            )
            .attr('width', barWidth)
            .attr(
                'height',
                Math.abs(baseline - point.y),
            )
}
