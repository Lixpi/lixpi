import { html } from '@lixpi/ui-primitives/dom'
import {
    type CompositionField,
    type CompositionFields,
    type CompositionManifest,
    type CompositionPort,
} from '@lixpi/svg-shapes-library/compositions'

type Fact = [string, string]

const group = (
    heading: string,
    facts: Fact[],
) => {
    if (!facts.length)
        return null

    const content = html`<dl>${facts.flatMap(([name, value]) => [html`<dt>${name}</dt>`, html`<dd>${value}</dd>`])}</dl>`

    return html`<section className="block-fact-group"><h3>${heading}</h3>${content}</section>`
}

const fieldDetails = (field: CompositionField): string => {
    const parts = [field.type, field.required
        && field.default === undefined
        ? 'required'
        : 'optional']

    if (field.default !== undefined)
        parts.push(
            typeof field.default === 'object' ? 'has a preset value' : `defaults to ${field.default === '' ? 'empty text' : String(field.default)}`,
        )

    if (field.enum?.length)
        parts.push(`choose from ${field.enum.join(', ')}`)

    if (field.minimum !== undefined)
        parts.push(`minimum ${field.minimum}`)

    if (field.maximum !== undefined)
        parts.push(`maximum ${field.maximum}`)

    if (field.maxLength !== undefined)
        parts.push(`maximum length ${field.maxLength}`)

    if (field.items)
        parts.push(`item type ${field.items.type}`)

    if (field.properties)
        parts.push(`fields include ${Object.keys(field.properties).join(', ')}`)

    if (field.description)
        parts.push(field.description)

    return parts.join(' · ')
}

const signature = (fields: CompositionFields) =>
    Object.entries(fields).map(([name, field]) => `${name} (${field.type}${field.required ? ', required' : ''})`)
        .join(', ')

export const blockFacts = (manifest: CompositionManifest): HTMLElement => {
    const ports = (direction: CompositionPort['direction']): Fact[] =>
        manifest.ports.filter(port => port.direction === direction).map(port => {
            const parts = [port.dataType]
            const payload = manifest.dataTypes?.[port.dataType]

            if (direction === 'input')
                parts.push(manifest.requiredInputs?.includes(port.id) ? 'required' : 'optional')

            parts.push(port.multiple ? 'allows multiple connections' : 'one connection at a time')

            if (payload)
                parts.push(payload.properties ? signature(payload.properties) : payload.description ?? payload.type)

            return [port.id, parts.join(' · ')]
        })
    const settings: Fact[] = Object.entries(manifest.configuration).map(
        ([key, field]) => [
            field.title
                && field.title !== key
                ? `${field.title} (${key})`
                : key,
            fieldDetails(field),
        ],
    )
    const permissions: Fact[] = []
    const operations: Fact[] = []
    const metadata: Fact[] = [
        ['Entry', manifest.pin.entryId],
        ['Revision', String(manifest.pin.revision)],
        ['Manifest format', String(manifest.schemaVersion)],
    ]

    if (manifest.requires.capabilities.length)
        permissions.push(['Block', manifest.requires.capabilities.join(', ')])

    for (const view of manifest.interfaces ?? [])
        if (view.capabilities.length)
            permissions.push([`Interface ${view.id}`, view.capabilities.join(', ')])

    for (const operation of manifest.operations ?? []) {
        const parts = [operation.description]
        const input = signature(operation.input)
        const output = signature(operation.output)

        if (input)
            parts.push(`Accepts ${input}`)

        if (output)
            parts.push(`Returns ${output}`)

        if (operation.errors.length)
            parts.push(`Possible errors include ${operation.errors.join(', ')}`)

        operations.push([operation.id, parts.join(' · ')])

        if (operation.permissions.length)
            permissions.push([`Operation ${operation.id}`, operation.permissions.join(', ')])
    }

    const workloads: Fact[] = (manifest.workloads ?? []).map(workload => {
        const source = workload.source
        const parts = [
            workload.lifecycle === 'job' ? 'Job that runs to completion' : 'Persistent service',
            source.kind === 'image' ? `Image ${source.repository}@${source.digest}` : `Build from ${source.url} at ${source.commit} using ${source.buildFile}`,
            workload.architectures.join(', '),
        ]

        if (workload.operations.length)
            parts.push(`Handles ${workload.operations.join(', ')}`)

        return [workload.id, parts.join(' · ')]
    })
    const dependencies: Fact[] = manifest.dependencies.map(pin => [pin.entryId, `Revision ${pin.revision}`])

    if (manifest.requires.sdk !== undefined)
        metadata.push(['SDK version', String(manifest.requires.sdk)])

    if (manifest.requires.primitives.length)
        metadata.push(['Display elements', manifest.requires.primitives.join(', ')])

    if (manifest.tags?.length)
        metadata.push(['Tags', manifest.tags.join(', ')])

    if (manifest.provenance) {
        metadata.push(['Publisher', manifest.provenance.publisher], ['License', manifest.provenance.license])

        if (manifest.provenance.source)
            metadata.push(['Source', manifest.provenance.source])
    }

    return html`
        <div className="block-facts">
            ${group('Metadata', metadata)}
            ${group(
                'Inputs',
                ports('input'),
            )}
            ${group(
                'Outputs',
                ports('output'),
            )}
            ${group('Configuration', settings)}
            ${group('Operations', operations)}
            ${group('Jobs and services', workloads)}
            ${group('Requested permissions', permissions)}
            ${group('Dependencies', dependencies)}
        </div>
    ` as HTMLElement
}
