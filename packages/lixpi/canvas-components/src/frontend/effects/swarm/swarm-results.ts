import {
    type MeshData,
    type TextureInput,
} from '@lixpi/canvas-engine/frontend/rendering'
import {
    type CanvasTheme,
} from '../../theme/canvas-theme.ts'
import {
    resultLayout,
    type SwarmResult,
    type SwarmOptions,
} from './swarm-geometry.ts'

type Kind = SwarmResult['kind']
const padding = 4

// The three layers share a left-center origin. The frame anchors the stack
// to the top or bottom edge facing the lead.
export const resultLayers = (kind: Kind) => {
    const {
        width,
        height,
    } = resultLayout[kind]
    const left = -padding
    const right = left + width + padding * 2
    const top = -padding - height / 2
    const bottom = top + height + padding * 2
    const layer = (index: number): MeshData => {
        const v0 = index / 3
        const v1 = (index + 1) / 3

        return {
            positions: new Float32Array([left, top, right, top, right, bottom, left, bottom]),
            uvs: new Float32Array([0, v0, 1, v0, 1, v1, 0, v1]),
            indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
            version: 0,
        }
    }

    return {
        panel: layer(0),
        figure: layer(1),
        finding: layer(2),
    }
}

type Brush = OffscreenCanvasRenderingContext2D
type Point = {
    x: number
    y: number
}

const dot = (
    ctx: Brush,
    point: Point,
    radius: number,
    color: string,
) => {
    ctx.fillStyle = color
    ctx.beginPath()
    ctx.arc(
        point.x,
        point.y,
        radius,
        0,
        2 * Math.PI,
    )
    ctx.fill()
}

const edge = (
    ctx: Brush,
    from: Point,
    to: Point,
) => {
    ctx.moveTo(from.x, from.y)
    ctx.lineTo(to.x, to.y)
}

// A dot represents one selected paper. Place related papers around their
// most connected paper, then join the three topics across the map.
const drawSources = (
    ctx: Brush,
    result: Extract<SwarmResult, { kind: 'papers' }>,
    colors: string[],
    theme: CanvasTheme,
) => {
    const hubs = [{
        x: 92,
        y: 67,
    }, {
        x: 234,
        y: 40,
    }, {
        x: 373,
        y: 72,
    }]
    ctx.strokeStyle = theme.colors.muted
    ctx.globalAlpha = 0.55
    ctx.lineWidth = 1.4
    ctx.beginPath()
    edge(
        ctx,
        hubs[0],
        hubs[1],
    )
    edge(
        ctx,
        hubs[1],
        hubs[2],
    )
    edge(
        ctx,
        hubs[2],
        hubs[0],
    )
    ctx.stroke()

    for (const [i, topic] of result.topics.entries()) {
        const center = hubs[i]
        const points = [center]
        const color = colors[i]
        ctx.strokeStyle = color
        ctx.globalAlpha = 0.55
        ctx.beginPath()

        for (let j = 1; j < topic.count; j++) {
            const angle = 2.4 * j + i
            const distance = 14.5 * Math.sqrt(j)
            const point = {
                x: center.x + Math.cos(angle) * distance,
                y: center.y + Math.sin(angle) * distance,
            }
            edge(
                ctx,
                center,
                point,
            )

            if (j > 3)
                edge(
                    ctx,
                    points[j - 3],
                    point,
                )

            points.push(point)
        }

        ctx.stroke()
        ctx.globalAlpha = 1

        for (const [index, point] of points.entries())
            dot(
                ctx,
                point,
                index === 0 ? 7 : 3 + (index % 3),
                color,
            )
    }
}

// Both the comparison and the training trace read the same measurements.
const drawTraining = (
    ctx: Brush,
    result: Extract<SwarmResult, { kind: 'evaluation' }>,
    accent: string,
    theme: CanvasTheme,
) => {
    const {
        baseline,
        epochs,
    } = result
    const low = Math.min(baseline, ...epochs)
    const range = Math.max(1, Math.max(baseline, ...epochs) - low)
    const y = (value: number) => 82 - (68 * (value - low)) / range
    const points = epochs.map(
        (value, index) => ({
            x: 26 + 348 * index / (epochs.length - 1),
            y: y(value),
        }),
    )
    ctx.beginPath()
    ctx.strokeStyle = theme.colors.muted
    ctx.lineWidth = 1.6

    for (let x = 26; x < 374; x += 10) {
        ctx.moveTo(
            x,
            y(baseline),
        )
        ctx.lineTo(
            x + 5,
            y(baseline),
        )
    }

    ctx.stroke()
    ctx.beginPath()
    ctx.strokeStyle = accent
    ctx.lineJoin = 'round'
    ctx.lineWidth = 2
    ctx.moveTo(points[0].x, points[0].y)

    for (const point of points.slice(1))
        ctx.lineTo(point.x, point.y)

    ctx.stroke()
    ctx.lineTo(374, 82)
    ctx.lineTo(26, 82)
    ctx.globalAlpha = 0.1
    ctx.fillStyle = accent
    ctx.fill()
    ctx.globalAlpha = 1

    for (const point of points)
        dot(
            ctx,
            point,
            point === points.at(-1) ? 4 : 2.5,
            accent,
        )
}

// Use the workspace's regular text, panel and control sizes throughout.
// Position, spacing and text color distinguish headings from metadata.
const textStyles = (
    ctx: Brush,
    theme: CanvasTheme,
) => {
    const {
        colors,
        typography,
    } = theme
    const font = (size: number) => `400 ${size}px ${typography.fontFamily}`
    const body = font(typography.fontSize)
    const detail = font(typography.panelFontSize)
    const small = font(theme.controls.typography.fontSize)
    const write = (
        value: string,
        x: number,
        y: number,
        style: {
            font?: string
            ink?: string
            right?: boolean
        } = {},
    ) => {
        ctx.font = style.font ?? detail
        ctx.fillStyle = style.ink ?? colors.text
        ctx.textAlign = style.right ? 'right' : 'left'
        ctx.fillText(
            value,
            x,
            y,
        )
    }
    const paragraph = (
        value: string,
        x: number,
        y: number,
        width: number,
    ) => {
        const leading = typography.panelFontSize * typography.panelLineHeight
        const style = { ink: colors.muted }
        ctx.font = detail
        let line = ''

        for (const word of value.split(' ')) {
            const next = line ? `${line} ${word}` : word

            if (
                line
                && ctx.measureText(next).width > width
            ) {
                write(
                    line,
                    x,
                    y,
                    style,
                )
                y += leading
                line = word
            } else
                line = next
        }

        write(
            line,
            x,
            y,
            style,
        )

        return y + leading
    }
    const meta = (
        value: string,
        x: number,
        y: number,
        right = false,
    ) =>
        write(
            value,
            x,
            y,
            {
                font: small,
                ink: colors.muted,
                right,
            },
        )

    return {
        font,
        body,
        detail,
        write,
        paragraph,
        meta,
    }
}

type TextStyles = ReturnType<typeof textStyles>

const drawReview = (
    ctx: Brush,
    result: Extract<SwarmResult, { kind: 'papers' }>,
    text: TextStyles,
    colors: string[],
) => {
    const total = result.topics.reduce((sum, topic) => sum + topic.count, 0)

    for (const [i, topic] of result.topics.entries()) {
        const y = 201 + 42 * i
        dot(
            ctx,
            {
                x: 25,
                y,
            },
            3.5,
            colors[i],
        )
        text.write(
            topic.name,
            40,
            y,
        )
        const share = Math.round((100 * topic.count) / total)
        text.meta(
            `${topic.count} papers · ${share}%`,
            444,
            y,
            true,
        )
        text.meta(
            topic.method,
            40,
            y + 17,
        )
    }
}

const drawComparison = (
    result: Extract<SwarmResult, { kind: 'evaluation' }>,
    text: TextStyles,
) => {
    const {
        write,
        meta,
    } = text
    meta(
        'Metric',
        22,
        204,
    )
    meta(
        'Baseline',
        225,
        204,
        true,
    )
    meta(
        'Tuned',
        332,
        204,
        true,
    )
    meta(
        'Change',
        444,
        204,
        true,
    )

    const row = (
        y: number,
        name: string,
        before: number,
        after: number,
        unit: string,
        precision: number,
    ) => {
        const right = { right: true }
        const delta = after - before
        const change = unit === '%' ? ' pp' : unit
        write(
            name,
            22,
            y,
        )
        write(
            before.toFixed(precision) + unit,
            225,
            y,
            right,
        )
        write(
            after.toFixed(precision) + unit,
            332,
            y,
            right,
        )
        write(
            (delta > 0 ? '+' : '') + delta.toFixed(precision) + change,
            444,
            y,
            right,
        )
    }

    row(
        233,
        result.metric,
        result.baseline,
        result.epochs.at(-1)!,
        '%',
        0,
    )
    row(
        261,
        'MRR',
        result.ranking[0],
        result.ranking[1],
        '',
        2,
    )
    row(
        289,
        'P95 latency',
        result.latency[0],
        result.latency[1],
        ' ms',
        0,
    )
}

const drawAttachments = (
    ctx: Brush,
    result: Extract<SwarmResult, { kind: 'report' }>,
    text: TextStyles,
    theme: CanvasTheme,
) => {
    text.meta(
        'Supporting files',
        734,
        76,
    )
    ctx.strokeStyle = theme.colors.muted
    ctx.lineJoin = 'round'
    ctx.lineWidth = 1.2

    for (const [i, name] of result.files.entries()) {
        const y = 111 + 42 * i
        ctx.beginPath()
        ctx.moveTo(734, y - 8)
        ctx.lineTo(742, y - 8)
        ctx.lineTo(747, y - 3)
        ctx.lineTo(747, y + 8)
        ctx.lineTo(734, y + 8)
        ctx.lineTo(734, y - 8)
        ctx.moveTo(742, y - 8)
        ctx.lineTo(742, y - 3)
        ctx.lineTo(747, y - 3)
        ctx.stroke()
        text.write(
            name,
            760,
            y,
        )
    }
}

const drawReport = (
    result: Extract<SwarmResult, { kind: 'report' }>,
    text: TextStyles,
    accent: string,
) => {
    text.write(
        result.recommendation,
        22,
        76,
        { font: text.font(16) },
    )
    const next = text.paragraph(
        result.finding,
        22,
        109,
        374,
    )
    text.paragraph(
        result.tradeoff,
        22,
        next + 12,
        374,
    )

    // The highlighted column and the point on the chart describe the same run.
    const selected = bestRecall(result)
    text.meta(
        'Candidates reranked',
        22,
        252,
    )
    text.write(
        'Recall@10',
        22,
        284,
    )
    text.write(
        'P95 latency',
        22,
        314,
    )
    text.write(
        'Time left in budget',
        22,
        344,
    )

    for (const [index, trial] of result.trials.entries()) {
        const x = 177 + (757 * (index + 1)) / result.trials.length
        const margin = result.budget - trial.latency
        const style = {
            right: true,
            ink: margin >= 0
                && trial.recall === selected
                ? accent
                : undefined,
        }
        text.write(
            trial.label,
            x,
            252,
            style,
        )
        text.write(
            `${trial.recall}%`,
            x,
            284,
            style,
        )
        text.write(
            `${trial.latency} ms`,
            x,
            314,
            style,
        )
        text.write(
            margin < 0 ? `${-margin} ms over` : `${margin} ms`,
            x,
            344,
            style,
        )
    }
}

type Brief = NonNullable<SwarmOptions['brief']>
export const briefSize = {
    x: 956,
    y: 90,
}

export const briefTexture = (
    brief: Brief,
    theme: CanvasTheme,
): TextureInput => {
    const source = new OffscreenCanvas(briefSize.x * 2, briefSize.y * 2)
    const ctx = source.getContext('2d')!
    const text = textStyles(ctx, theme)
    ctx.scale(2, 2)
    ctx.textBaseline = 'middle'
    text.meta(
        'Research brief',
        1,
        11,
    )
    text.write(
        brief.question,
        0,
        43,
        { font: text.font(21) },
    )
    text.write(
        `${brief.task} ${brief.constraint}`,
        1,
        77,
        { ink: theme.colors.muted },
    )

    return {
        kind: 'image',
        source,
        mipmaps: true,
    }
}

const bestRecall = (result: Extract<SwarmResult, { kind: 'report' }>) => Math.max(
    ...result.trials.filter(trial => trial.latency <= result.budget).map(trial => trial.recall),
)

// Compare shortlist sizes against the latency limit in the brief.
const drawTradeoff = (
    ctx: Brush,
    result: Extract<SwarmResult, { kind: 'report' }>,
    text: TextStyles,
    theme: CanvasTheme,
    accent: string,
) => {
    const {
        trials,
        budget,
    } = result
    const fastest = Math.min(...trials.map(trial => trial.latency))
    const slowest = Math.max(...trials.map(trial => trial.latency))
    const lowest = Math.min(...trials.map(trial => trial.recall))
    const highest = Math.max(...trials.map(trial => trial.recall))
    const x = (latency: number) => 434 + (238 * (latency - fastest)) / Math.max(1, slowest - fastest)
    const limit = x(budget)
    const points = trials.map(
        trial => ({
            x: x(trial.latency),
            y: 188 - 74 * (trial.recall - lowest) / Math.max(1, highest - lowest),
        }),
    )
    const selected = bestRecall(result)
    text.meta(
        'Recall vs. P95 latency',
        430,
        76,
    )
    ctx.strokeStyle = theme.colors.muted
    ctx.lineWidth = 1
    ctx.beginPath()

    for (let y = 97; y < 196; y += 7) {
        ctx.moveTo(limit, y)
        ctx.lineTo(limit, y + 3)
    }

    ctx.stroke()
    ctx.beginPath()
    ctx.strokeStyle = accent
    ctx.lineWidth = 1.8
    ctx.moveTo(points[0].x, points[0].y)

    for (const point of points.slice(1))
        ctx.lineTo(point.x, point.y)

    ctx.stroke()

    for (const [i, trial] of trials.entries()) {
        const point = points[i]
        const active = trial.recall === selected && trial.latency <= budget
        dot(
            ctx,
            point,
            active ? 5 : 3,
            trial.latency > budget ? theme.colors.muted : accent,
        )

        if (active)
            text.write(
                trial.label,
                point.x - 5,
                point.y - 17,
                { right: true },
            )
    }

    text.meta(
        `${fastest} ms`,
        430,
        211,
    )
    text.meta(
        `${budget} ms limit`,
        limit - 33,
        211,
    )
    text.meta(
        `${slowest} ms`,
        689,
        211,
        true,
    )
    text.meta(
        `${lowest}%`,
        447,
        187,
    )
    text.meta(
        `${highest}%`,
        689,
        97,
        true,
    )
}

export const resultTexture = (
    result: SwarmResult,
    theme: CanvasTheme,
): TextureInput => {
    const {
        width,
        height,
    } = resultLayout[result.kind]
    const stride = height + 2 * padding
    const source = new OffscreenCanvas((width + 2 * padding) * 2, 3 * stride * 2)
    const ctx = source.getContext('2d')!
    const { colors } = theme
    const text = textStyles(ctx, theme)
    const accent = theme.colorScheme === 'dark' ? result.color : colors.accent
    const topics = [accent, colors.success, theme.colorScheme === 'dark' ? colors.warning : colors.muted]
    const step = {
        papers: '01',
        evaluation: '02',
        report: '03',
    }[result.kind]

    ctx.scale(2, 2)
    ctx.translate(padding, padding)
    ctx.textBaseline = 'middle'
    ctx.beginPath()
    ctx.roundRect(
        0,
        0,
        width,
        height,
        theme.shape.nodeRadius,
    )
    ctx.fillStyle = colors.surface
    ctx.fill()
    ctx.strokeStyle = colors.border
    ctx.lineWidth = 1
    ctx.stroke()
    text.write(
        step,
        22,
        29,
        { ink: accent },
    )
    text.write(
        result.title,
        53,
        29,
        { font: text.font(18) },
    )

    if (result.kind === 'report')
        text.meta(
            result.summary,
            width - 22,
            29,
            true,
        )
    else
        text.meta(
            result.summary,
            22,
            54,
        )

    ctx.translate(0, stride)
    ctx.save()

    if (result.kind === 'papers') {
        ctx.translate(0, 62)
        drawSources(
            ctx,
            result,
            topics,
            theme,
        )
    } else if (result.kind === 'evaluation') {
        text.meta(
            `${result.metric} by epoch`,
            152,
            175,
        )
        text.meta(
            'Epoch 1',
            22,
            175,
        )
        text.meta(
            `Epoch ${result.epochs.length}`,
            378,
            175,
            true,
        )
        text.meta(
            `${result.epochs.at(-1)}%`,
            444,
            84,
            true,
        )
        text.meta(
            `${result.baseline}%`,
            444,
            152,
            true,
        )
        ctx.translate(0, 70)
        drawTraining(
            ctx,
            result,
            accent,
            theme,
        )
    } else {
        drawTradeoff(
            ctx,
            result,
            text,
            theme,
            accent,
        )
        drawAttachments(
            ctx,
            result,
            text,
            theme,
        )
    }

    ctx.restore()
    ctx.translate(0, stride)

    if (result.kind === 'papers')
        drawReview(
            ctx,
            result,
            text,
            topics,
        )
    else if (result.kind === 'evaluation')
        drawComparison(result, text)
    else
        drawReport(
            result,
            text,
            accent,
        )

    if (result.kind !== 'report') {
        text.write(
            result.kind === 'papers' ? 'Research hypothesis' : 'Experiment design',
            22,
            333,
            { ink: accent },
        )
        text.paragraph(
            result.kind === 'papers' ? result.hypothesis : result.method,
            22,
            355,
            width - 44,
        )
    }

    return {
        kind: 'image',
        source,
        mipmaps: true,
    }
}
