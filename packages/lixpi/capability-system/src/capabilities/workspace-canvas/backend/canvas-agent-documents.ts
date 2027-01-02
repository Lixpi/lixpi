import {
    type Node as ProseMirrorNode,
} from 'prosemirror-model'
import {
    type HeadlessProseMirrorEngine,
} from '@lixpi/prosemirror/backend/headless-engine'
import {
    type CanvasAgentDocument,
    type CanvasAgentDocumentEdit,
    type CanvasAgentPreparedStep,
} from './canvas-agent-ports.ts'
import { readAgentChart } from './chart-agent-catalog.ts'
import {
    resolveCanvasChart,
    type CanvasNode,
    type ChartSpec,
} from '@lixpi/constants'

export type DocumentPassage = {
    start: number
    count: number
    expectedVersion?: number
}

export const readDocumentPassage = (
    document: CanvasAgentDocument,
    passage?: DocumentPassage,
) => {
    if (!passage)
        return document

    if (
        passage.expectedVersion !== undefined
        && passage.expectedVersion !== document.version
    )
        throw new Error('CANVAS_DOCUMENT_VERSION_CONFLICT')

    const blocks = 'content' in document.doc
        && Array.isArray(document.doc.content)
        ? document.doc.content
        : []
    const end = Math.min(passage.start + passage.count, blocks.length)

    return {
        version: document.version,
        start: passage.start,
        blocks: blocks.slice(passage.start, end),
        totalBlocks: blocks.length,
        ...(end < blocks.length ? { nextStart: end } : {}),
    }
}

export const createCanvasDocumentContent = (content: string | undefined): object => ({
    type: 'doc',
    content: (content ?? '').split('\n').map(
        text => ({
            type: 'paragraph',
            ...(text ? { content: [{
                type: 'text',
                text,
            }] } : {}),
        }),
    ),
})

const linkTargets = (doc: ProseMirrorNode): Set<unknown> => {
    const links = new Set<unknown>()

    doc.descendants(node => {
        for (const mark of node.marks)
            if (mark.type.name === 'link')
                links.add(mark.attrs.href)
    })

    return links
}

const isSafeLink = (href: unknown): boolean => {
    if (
        typeof href !== 'string'
        || !href.trim()
    )
        return false

    try {
        return ['http:', 'https:', 'mailto:', 'tel:'].includes(new URL(href, 'https://workspace.invalid').protocol)
    } catch {
        return false
    }
}

const validateNewLinks = (
    before: ProseMirrorNode,
    after: ProseMirrorNode,
): void => {
    const previous = linkTargets(before)

    for (const href of linkTargets(after))
        if (
            !previous.has(href)
            && !isSafeLink(href)
        )
            throw new Error('CANVAS_DOCUMENT_INVALID_LINK')
}

// An agent can add a live reference only to a chart whose data it can resolve
// in the current workspace graph. Already saved dangling references are kept.
const chartSourceSpecs = (value: unknown): ChartSpec[] => {
    if (
        !value
        || typeof value !== 'object'
    )
        return []

    const node = value as {
        type?: string
        attrs?: { spec?: unknown }
        content?: unknown[]
    }

    if (node.type === 'chart') {
        const spec = readAgentChart(node.attrs?.spec)

        return spec.source ? [spec] : []
    }

    return Array.isArray(node.content) ? node.content.flatMap(chartSourceSpecs) : []
}

export const validateDocumentChartSources = (
    prepared: CanvasAgentPreparedStep,
    nodes: readonly CanvasNode[],
): void => {
    const references = chartSourceSpecs(prepared.before)

    for (const spec of chartSourceSpecs(prepared.after)) {
        const previous = references.findIndex(item => item.kind === spec.kind && item.source?.nodeId === spec.source?.nodeId)

        if (previous >= 0) {
            references.splice(previous, 1)

            continue
        }

        if (!nodes.some(node => node.type === 'chart' && node.nodeId === spec.source?.nodeId))
            throw new Error('CANVAS_CHART_SOURCE_NOT_FOUND')

        if (!resolveCanvasChart(spec, nodes))
            throw new Error('CANVAS_CHART_SOURCE_INCOMPATIBLE')
    }
}

export const prepareCanvasDocumentStep = (
    engine: HeadlessProseMirrorEngine,
    edit: CanvasAgentDocumentEdit,
): CanvasAgentPreparedStep | undefined => {
    const before = engine.snapshot()

    try {
        if ('stepJson' in edit) {
            const step = JSON.parse(edit.stepJson)
            const { transaction } = engine.applyStepJson(step)
            engine.doc.check()
            validateNewLinks(transaction.before, transaction.doc)

            return transaction.doc.eq(transaction.before) ? undefined : {
                step: transaction.steps[0]!.toJSON() as object,
                before,
                after: engine.snapshot(),
            }
        }

        const transaction = engine.state.tr

        if ('contentJson' in edit) {
            const content: unknown = JSON.parse(edit.contentJson)

            if (
                !Array.isArray(content)
                || !content.length
                || content.length > 256
            )
                throw new Error('CANVAS_DOCUMENT_CONTENT_INVALID')

            const replacement = engine.schema.nodeFromJSON({
                type: 'doc',
                content,
            })
            replacement.check()
            transaction.replaceWith(
                0,
                engine.doc.content.size,
                replacement.content,
            )
        } else if ('chart' in edit) {
            const spec = readAgentChart(edit.chart)
            const position = engine.doc.resolve(edit.position)
            const chart = engine.schema.nodes.chart

            if (
                !chart
                || position.depth !== 0
                || !position.parent.canReplaceWith(
                    position.index(),
                    position.index(),
                    chart,
                )
            )
                throw new Error('CANVAS_DOCUMENT_STEP_INVALID')

            transaction.insert(
                edit.position,
                chart.create({ spec }),
            )
        } else {
            if (
                edit.from > edit.to
                || edit.to > engine.doc.content.size
            )
                throw new Error('CANVAS_DOCUMENT_RANGE_INVALID')

            transaction.insertText(
                edit.text,
                edit.from,
                edit.to,
            )
        }

        if (
            transaction.steps.length === 0
            || transaction.doc.eq(transaction.before)
        )
            return undefined

        if (transaction.steps.length !== 1)
            throw new Error('CANVAS_DOCUMENT_MULTIPLE_STEPS')

        transaction.doc.check()
        validateNewLinks(transaction.before, transaction.doc)

        return {
            step: transaction.steps[0]!.toJSON() as object,
            before,
            after: transaction.doc.toJSON() as object,
        }
    } catch (error) {
        if (
            error instanceof Error
            && error.message === 'CANVAS_DOCUMENT_INVALID_LINK'
        )
            throw error

        throw new Error('CANVAS_DOCUMENT_STEP_INVALID')
    }
}
