import {
    type CompositionCanvasNode,
} from '@lixpi/constants'
import {
    compositionPinKey,
    type CompositionManifest,
    type CompositionPin,
} from '@lixpi/svg-shapes-library/compositions'
import { resolveCompositionGraph } from '@lixpi/svg-shapes-library/composition-graph'
import {
    CompositionView,
    type CompositionActionRequest,
    type CompositionHost,
} from '@lixpi/canvas-components/nodes/composition'
import { createDocumentHtml } from '@lixpi/ui-primitives/dom'
import { createButton } from '@lixpi/ui-kit/components/button'
import {
    type WorkspaceNodeShells,
} from './workspace-node-shells.ts'

export type WorkspaceCompositionRuntimeRequest = {
    requestId: string
    operationId: string
    target: {
        kind: 'workload'
        runtimeId: string
    }
    input: Record<string, unknown>
    confirmedDigest?: string
}

type CompositionReplacement = {
    pin: CompositionPin
    configuration: Record<string, unknown>
    deploymentId?: string | null
}

export type WorkspaceCompositionRuntimePort = {
    loadArtifact: (
        pin: CompositionPin,
        path: string,
        signal: AbortSignal,
    ) => Promise<Uint8Array>
    preview: (
        request: WorkspaceCompositionRuntimeRequest,
        signal: AbortSignal,
    ) => Promise<{
        proposal: unknown
        proposalDigest: string
    }>
    invoke: (
        request: WorkspaceCompositionRuntimeRequest,
        signal: AbortSignal,
    ) => Promise<unknown>
    repair?: (
        nodeId: string,
        replacement: CompositionReplacement,
    ) => Promise<unknown>
    upgrade?: (
        nodeId: string,
        replacement: CompositionReplacement,
    ) => Promise<unknown>
    principalId: string
}

class CompositionOperationConfirmation {
    private dialog?: HTMLDialogElement

    async confirm(
        document: Document,
        proposal: unknown,
        signal: AbortSignal,
    ): Promise<void> {
        signal.throwIfAborted()

        if (this.dialog)
            throw new Error('Another operation is awaiting confirmation')

        const html = createDocumentHtml(document)

        return new Promise((resolve, reject) => {
            const confirm = createButton({
                document,
                label: 'Confirm operation',
                onClick: () => finish(true),
            }).element
            const cancel = createButton({
                document,
                label: 'Cancel',
                onClick: () => finish(false),
            }).element
            const dialog = html`
                <dialog
                    className="workspace-composition-management-dialog"
                    aria-label="Confirm composition operation"
                >
                <h2>Confirm composition operation</h2><pre>${JSON.stringify(
                    proposal,
                    null,
                    2,
                )}</pre>${cancel}${confirm}
            </dialog>
            ` as HTMLDialogElement
            this.dialog = dialog
            const abort = () => finish(false)
            const finish = (approved: boolean) => {
                if (this.dialog !== dialog)
                    return

                this.dialog = undefined
                signal.removeEventListener('abort', abort)
                dialog.remove()

                if (approved)
                    resolve()
                else
                    reject(
                        new Error('Operation confirmation canceled'),
                    )
            }
            dialog.addEventListener('cancel', event => {
                event.preventDefault()
                finish(false)
            })
            signal.addEventListener(
                'abort',
                abort,
                { once: true },
            )
            document.body.append(dialog)
            dialog.showModal()
            cancel.focus()
        })
    }
}

export class WorkspaceCompositionNode {
    readonly element: HTMLElement
    private readonly view: CompositionView
    private readonly manifests = new Map<string, CompositionManifest>()
    private readonly artwork = new Map<string, string>()
    private readonly permittedOperations: string[] = []
    private readonly confirmation = new CompositionOperationConfirmation()
    private readonly host: CompositionHost
    private readonly repairButton: HTMLButtonElement
    private readonly upgradeButton: HTMLButtonElement
    private repairDialog?: HTMLDialogElement
    private request?: AbortController
    private current: CompositionCanvasNode
    private generation = 0
    private destroyed = false

    constructor(
        node: CompositionCanvasNode,
        shells: WorkspaceNodeShells,
        private readonly resolve?: (
            pin: CompositionPin,
            signal?: AbortSignal,
        ) => Promise<CompositionManifest>,
        private readonly runtime?: WorkspaceCompositionRuntimePort,
    ) {
        this.current = node
        const elements = shells.create(
            node,
            'workspace-composition-node',
            {},
        )
        this.element = elements.nodeEl
        this.host = {
            resolveComposition: pin => this.manifests.get(
                compositionPinKey(pin),
            ),
            resolveArtwork: (shapeId, pin) => this.artwork.get(`${compositionPinKey(pin)}:${shapeId}`),
            operations: this.permittedOperations,
            onAction: async request => void (await this.execute(request, this.request!.signal)),
            interfaces: runtime ? {
                scope: {
                    principalId: runtime.principalId,
                    viewId: node.nodeId,
                    deploymentId: node.composition.deploymentId,
                },
                operations: this.permittedOperations,
                load: async (
                    {
                        manifest,
                        interface: declared,
                    },
                    signal,
                ) => new TextDecoder().decode(await runtime.loadArtifact(
                    manifest.pin,
                    declared.entry,
                    signal,
                )),
                invoke: (request, signal) => this.execute(
                    {
                        pin: request.scope.pin,
                        operation: request.operation,
                        input: request.input as Record<string, unknown>,
                    },
                    signal,
                ),
            } : undefined,
        }
        this.view = new CompositionView({
            document: this.element.ownerDocument,
            configuration: node.composition.configuration,
            host: this.host,
        })
        this.repairButton = createButton({
            document: this.element.ownerDocument,
            label: 'Repair composition',
            onClick: () => this.openReplacement('repair'),
        }).element
        this.upgradeButton = createButton({
            document: this.element.ownerDocument,
            label: 'Upgrade composition',
            onClick: () => this.openReplacement('upgrade'),
        }).element
        this.repairButton.hidden = true
        this.upgradeButton.hidden = true

        for (const control of [this.view.element, this.repairButton, this.upgradeButton])
            control.classList.add('nopan')

        elements.frame.setContent([this.view.element, this.repairButton, this.upgradeButton])
        void this.load(node)
    }

    update(node: CompositionCanvasNode): void {
        const previous = this.current
        this.current = node

        if (JSON.stringify(previous.composition) !== JSON.stringify(node.composition))
            void this.load(node)
    }

    private async load(node: CompositionCanvasNode): Promise<void> {
        const generation = ++this.generation
        this.request?.abort()
        const request = new AbortController()
        this.request = request
        this.repairButton.hidden = true
        this.upgradeButton.hidden = true
        this.repairDialog?.remove()
        this.repairDialog = undefined
        this.permittedOperations.length = 0

        if (this.host.interfaces)
            this.host.interfaces.scope.deploymentId = node.composition.deploymentId

        this.manifests.clear()
        this.clearArtwork()
        this.view.update({ configuration: node.composition.configuration })

        if (!this.resolve)
            return

        try {
            const graph = await resolveCompositionGraph(
                node.composition.pin,
                this.resolve,
                request.signal,
            )

            if (
                this.destroyed
                || generation !== this.generation
            )
                return

            for (const [key, manifest] of graph.manifests)
                this.manifests.set(key, manifest)

            const root = this.manifests.get(
                compositionPinKey(node.composition.pin),
            )!

            if (
                this.runtime
                && node.composition.deploymentId
            )
                this.permittedOperations.push(...(root.operations ?? []).map(operation => operation.id))

            this.view.update({
                manifest: root,
                configuration: node.composition.configuration,
            })
            this.upgradeButton.hidden = !this.runtime?.upgrade

            await this.loadArtwork(node, request.signal)

            if (!request.signal.aborted)
                this.view.update({
                    manifest: root,
                    configuration: node.composition.configuration,
                })
        } catch {
            // The exact pin is unavailable or unauthorized. Keep the generic view placeholder.
            if (
                !request.signal.aborted
                && this.runtime?.repair
            )
                this.repairButton.hidden = false
        }
    }

    private openReplacement(mode: 'repair' | 'upgrade'): void {
        const replace = this.runtime?.[mode]

        if (
            !replace
            || this.repairDialog
        )
            return

        const document = this.element.ownerDocument
        const html = createDocumentHtml(document)
        const original = this.current.composition
        const entry = html`<input type="text" />` as HTMLInputElement
        const heading = mode === 'repair' ? 'Repair composition' : 'Upgrade composition'

        if (mode === 'upgrade') {
            entry.value = original.pin.entryId
            entry.readOnly = true
        }

        const revision = html`
            <input
                type="number"
                min="1"
                step="1"
            />
        ` as HTMLInputElement
        const configuration = html`<textarea rows="8"></textarea>` as HTMLTextAreaElement
        configuration.value = JSON.stringify(
            original.configuration,
            null,
            2,
        )
        const detach = html`<input type="checkbox" />` as HTMLInputElement
        const message = html`
            <p
                role="status"
                aria-live="polite"
            ></p>
        ` as HTMLElement
        const close = () => {
            this.repairDialog?.remove()
            this.repairDialog = undefined
            const trigger = mode === 'repair' ? this.repairButton : this.upgradeButton
            trigger.focus()
        }
        const cancel = createButton({
            document,
            label: 'Keep existing pin',
            onClick: close,
        }).element
        const confirm = createButton({
            document,
            label: mode === 'repair' ? 'Confirm replacement' : 'Confirm upgrade',
            onClick: async () => {
                try {
                    const pin = {
                        entryId: entry.value.trim(),
                        revision: Number(revision.value),
                    }

                    if (
                        !pin.entryId
                        || !Number.isSafeInteger(pin.revision)
                        || pin.revision < 1
                    )
                        throw new Error('Enter an exact entry ID and positive revision.')

                    if (
                        mode === 'upgrade'
                        && (pin.entryId !== original.pin.entryId || pin.revision <= original.pin.revision)
                    )
                        throw new Error('Choose a later revision of the same composition.')

                    const value: unknown = JSON.parse(configuration.value)

                    if (
                        !value
                        || typeof value !== 'object'
                        || Array.isArray(value)
                    )
                        throw new Error('Configuration must be a JSON object.')

                    confirm.disabled = true
                    cancel.disabled = true
                    message.textContent = 'Checking replacement compatibility…'
                    await replace(
                        this.current.nodeId,
                        {
                            pin,
                            configuration: value as Record<string, unknown>,
                            ...(detach.checked
                                && original.deploymentId
                                ? { deploymentId: null }
                                : {}),
                        },
                    )
                    close()
                } catch (error) {
                    confirm.disabled = false
                    cancel.disabled = false
                    message.textContent = error instanceof Error ? error.message : 'Composition change failed.'
                }
            },
        }).element
        const dialog = html`
            <dialog
                className="workspace-composition-management-dialog"
                aria-label=${heading}
            >
            <h2>${heading}</h2>
            <p>${mode === 'repair' ? 'Unavailable pin' : 'Current pin'}: ${compositionPinKey(original.pin)}. Select an exact replacement revision and provide its full configuration. Existing connections remain subject to compatibility checks.</p>
            <label>Replacement entry ID ${entry}</label>
            <label>Replacement revision ${revision}</label>
            <label>Configuration ${configuration}</label>
            ${
                original.deploymentId ? html`
                    <label>${detach} Detach this visual reference from deployment ${original.deploymentId}. The deployment will keep running under its existing controls.</label>
                ` : null
            }
            ${message}${cancel}${confirm}
        </dialog>
        ` as HTMLDialogElement
        dialog.addEventListener('cancel', event => {
            event.preventDefault()

            if (!confirm.disabled)
                close()
        })
        this.repairDialog = dialog
        document.body.append(dialog)
        dialog.showModal()
        entry.focus()
    }

    private async loadArtwork(
        node: CompositionCanvasNode,
        signal: AbortSignal,
    ): Promise<void> {
        if (!this.runtime)
            return

        const shapeIds = new Set<string>()
        const collect = (value: unknown): void => {
            if (Array.isArray(value))
                value.forEach(collect)
            else if (
                value
                && typeof value === 'object'
            ) {
                const record = value as Record<string, unknown>

                if (typeof record.shapeId === 'string')
                    shapeIds.add(record.shapeId)

                Object.values(record).forEach(collect)
            }
        }

        collect(node.composition.configuration)

        for (const manifest of this.manifests.values()) {
            collect(manifest.layout)
            collect(manifest.configuration)
        }

        for (const [key, manifest] of this.manifests) {
            for (const shapeId of shapeIds) {
                const path = `assets/${shapeId}.svg`
                const artifact = manifest.artifacts?.find(candidate => candidate.path === path)

                if (
                    !artifact
                    || signal.aborted
                )
                    continue

                try {
                    const bytes = await this.runtime.loadArtifact(
                        manifest.pin,
                        path,
                        signal,
                    )

                    if (!signal.aborted) {
                        const copy = new Uint8Array(bytes).buffer
                        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', copy))
                        const actual = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')

                        if (
                            actual === artifact.sha256
                            && bytes.byteLength === artifact.bytes
                            && !signal.aborted
                        )
                            this.artwork.set(
                                `${key}:${shapeId}`,
                                URL.createObjectURL(
                                    new Blob([copy], { type: 'image/svg+xml' }),
                                ),
                            )
                    }
                } catch {
                    // Missing artwork cannot trigger an unauthenticated fallback.
                }
            }
        }
    }

    private clearArtwork(): void {
        for (const url of this.artwork.values())
            URL.revokeObjectURL(url)

        this.artwork.clear()
    }

    private async execute(
        action: CompositionActionRequest,
        signal: AbortSignal,
    ): Promise<unknown> {
        const { composition } = this.current

        if (
            !this.runtime
            || !composition.deploymentId
            || compositionPinKey(composition.pin) !== compositionPinKey(action.pin)
        )
            throw new Error('This operation has no authorized deployment')

        const request: WorkspaceCompositionRuntimeRequest = {
            requestId: crypto.randomUUID(),
            operationId: action.operation,
            target: {
                kind: 'workload',
                runtimeId: composition.deploymentId,
            },
            input: action.input,
        }
        const preview = await this.runtime.preview(request, signal)
        await this.confirmation.confirm(
            this.element.ownerDocument,
            preview.proposal,
            signal,
        )
        signal.throwIfAborted()

        return this.runtime.invoke(
            {
                ...request,
                confirmedDigest: preview.proposalDigest,
            },
            signal,
        )
    }

    destroy(): void {
        this.destroyed = true
        this.request?.abort()
        this.repairDialog?.remove()
        this.repairDialog = undefined
        this.clearArtwork()
        this.manifests.clear()
        this.view.destroy()
    }
}
