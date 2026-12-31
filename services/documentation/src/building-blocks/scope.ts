import { createButton } from '@lixpi/ui-kit/components/button'
import { html } from '@lixpi/ui-primitives/dom'
import {
    type WorkspaceCatalogClient,
    type BlockMetadata,
} from './registry.ts'

export const scopeControl = (
    client: WorkspaceCatalogClient,
    entryId: string,
    metadata: BlockMetadata,
    signal: AbortSignal,
    refresh: () => void,
): HTMLElement => {
    const control = html`<section className="block-promotion"></section>` as HTMLElement
    const { workspaceId } = metadata

    if (
        !metadata.canMakeGlobal
        || !workspaceId
        || metadata.origin !== 'agent'
        || !['workspace', 'selected'].includes(metadata.scope)
    )
        return control

    const status = html`<p role="status"></p>` as HTMLElement
    const reset = () => {
        status.textContent = ''
        control.replaceChildren(start, status)
        start.disabled = false
    }
    const failed = (error: unknown) => {
        if (signal.aborted)
            return

        reset()
        status.textContent = error instanceof Error ? error.message : 'Could not update access.'
    }
    const review = async () => {
        start.disabled = true
        status.textContent = 'Checking dependencies and access…'

        try {
            const preview = await client.previewGlobal(
                entryId,
                workspaceId,
                signal,
            )

            if (signal.aborted)
                return

            if (preview.blocked) {
                status.textContent = 'This change would break a connection or expose a private dependency. Resolve those conflicts first.'
                start.disabled = false

                return
            }

            const cancel = createButton({
                label: 'Cancel',
                variant: 'secondary',
                onClick: () => {
                    reset()
                    start.focus()
                },
            }).element
            const confirm = createButton({
                label: 'Confirm',
                onClick: async () => {
                    confirm.disabled = true
                    cancel.disabled = true

                    try {
                        await client.makeGlobal(
                            entryId,
                            workspaceId,
                            signal,
                            preview,
                        )

                        if (!signal.aborted)
                            refresh()
                    } catch (error) {
                        failed(error)
                    }
                },
            }).element
            const revisions = preview.revisions === 1 ? 'this revision' : `all ${preview.revisions} revisions`
            status.textContent = `Everyone in ${preview.organizationName} will be able to use ${revisions} and future revisions, including their files. People outside the organization won’t have access.`
            control.replaceChildren(
                status,
                cancel,
                confirm,
            )
            cancel.focus()
        } catch (error) {
            failed(error)
        }
    }
    const start = createButton({
        label: 'Make global',
        variant: 'secondary',
        onClick: () => void review(),
    }).element
    reset()

    return control
}
