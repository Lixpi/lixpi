import {
    existsSync,
    readdirSync,
    readFileSync,
} from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    chartCatalog,
    chartExamples,
} from '@lixpi/constants/chart-catalog'
import { chartExampleDetails } from '@lixpi/constants/chart-example-details'
import { chartFamilies } from './families.ts'
import {
    chartInterpretations,
    templateGuides,
} from './guidance.ts'
import { samplePreviewIds } from './sample-preview.ts'

const isText = (value: unknown): boolean => typeof value === 'string' && value.trim() !== ''

// These checks list the failing IDs, so a gap in the catalog names itself.
describe('Chart guidance', () => {
    it('describes every Apache example with use cases, instructions and a rectangular table', () => {
        const incomplete = chartExamples.filter(({ id }) => {
            const details = chartExampleDetails[id]

            return !(
                details
                && isText(details.description)
                && isText(details.instructions)
                && details.useCases.length > 0
                && details.useCases.every(isText)
                && details.columns.length > 0
                && details.columns.every(isText)
                && details.rows.length > 0
                && details.rows.every(row => row.length === details.columns.length)
            )
        })
        expect(incomplete.map(example => example.id)).toEqual([])
    })

    it('uses a sample preview for exactly the examples without a shipped image', () => {
        const folder = fileURLToPath(new URL('../../public/chart-examples', import.meta.url))
        const withoutImage = chartExamples.filter(({ id }) => !existsSync(`${folder}/${id}.webp`))
        expect(samplePreviewIds.toSorted()).toEqual(withoutImage.map(example => example.id).toSorted())
    })

    it('explains how to read every chart type and template', () => {
        const kinds = [...chartFamilies.map(family => family.category), ...chartCatalog.map(template => template.kind)]
        expect(kinds.filter(kind => !isText(chartInterpretations[kind]))).toEqual([])
    })

    it.each(chartCatalog)('gives the $kind template a description, use cases and instructions', ({ kind }) => {
        const guide = templateGuides[kind]!
        expect(isText(guide.description)).toBe(true)
        expect(isText(guide.instructions)).toBe(true)
        expect(guide.useCases.length).toBeGreaterThan(0)
        expect(guide.useCases.every(isText)).toBe(true)
    })

    it('stays out of the gallery, which reads published definitions from the registry', () => {
        const folder = fileURLToPath(new URL('.', import.meta.url))
        const bundled = readdirSync(folder)
            .filter(file => file.endsWith('.ts') && !file.endsWith('.test.ts') && file !== 'guidance.ts')
            .filter(file => /chartCatalog|chartExamples|chartExampleDetails|guidance\.ts/.test(readFileSync(`${folder}/${file}`, 'utf8')))
        expect(bundled).toEqual([])
    })
})
