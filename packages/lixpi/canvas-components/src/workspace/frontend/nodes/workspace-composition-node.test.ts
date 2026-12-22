// @vitest-environment happy-dom
import {
    expect,
    it,
    vi,
} from 'vitest'
import {
    type CompositionCanvasNode,
} from '@lixpi/constants'
import {
    type CompositionManifest,
} from '@lixpi/svg-shapes-library/compositions'
import { WorkspaceCompositionNode } from './workspace-composition-node.ts'
import {
    type WorkspaceNodeShells,
} from './workspace-node-shells.ts'

it('previews a deployment operation and only invokes it after a separate explicit confirmation', async () => {
    const manifest: CompositionManifest = {
        schemaVersion: 1,
        pin: {
            entryId: 'fixture/application',
            revision: 2,
        },
        name: 'Application',
        description: 'Fixture',
        requires: {
            primitives: ['action'],
            capabilities: [],
        },
        configuration: {},
        ports: [],
        dependencies: [],
        operations: [{
            id: 'train',
            description: 'Train',
            input: {},
            output: {},
            permissions: ['workload.invoke'],
            errors: [],
        }],
        layout: {
            type: 'action',
            operation: 'train',
            label: 'Train',
        },
        examples: [],
    }
    const node: CompositionCanvasNode = {
        type: 'composition',
        nodeId: 'view-1',
        position: {
            x: 0,
            y: 0,
        },
        dimensions: {
            width: 200,
            height: 120,
        },
        composition: {
            pin: manifest.pin,
            configuration: {},
            deploymentId: 'running-workload',
        },
    }
    const nodeEl = document.createElement('div')
    document.body.append(nodeEl)
    const shell = { create: () => ({
        nodeEl,
        frame: { setContent: (items: Node[]) => nodeEl.append(...items) },
    }) } as unknown as WorkspaceNodeShells
    const preview = vi.fn(async () => ({
        proposal: { action: 'train' },
        proposalDigest: 'confirmed-operation',
    }))
    const invoke = vi.fn(async () => ({ status: 'accepted' }))
    const upgrade = vi.fn(async () => ({ status: 'accepted' }))
    const view = new WorkspaceCompositionNode(node, shell, async () => manifest, {
        principalId: 'fixture',
        loadArtifact: async () => new Uint8Array(),
        preview,
        invoke,
        upgrade,
    })

    try {
        await vi.waitFor(() => expect(nodeEl.querySelector('.ui-composition-action button')).not.toBeNull())
        nodeEl.querySelector<HTMLButtonElement>('.ui-composition-action button')!.click()
        await vi.waitFor(() => expect(document.querySelector('dialog')).not.toBeNull())
        expect(preview).toHaveBeenCalledWith(expect.objectContaining({
            operationId: 'train',
            target: {
                kind: 'workload',
                runtimeId: 'running-workload',
            },
        }), expect.any(AbortSignal))
        expect(invoke).not.toHaveBeenCalled()
        const button = [...document.querySelectorAll('dialog button')].find(button => button.textContent === 'Confirm operation')!
        ;(button as HTMLButtonElement).click()
        await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith(expect.objectContaining({ confirmedDigest: 'confirmed-operation' }), expect.any(AbortSignal)))
        expect(document.querySelector('dialog')).toBeNull()

        const upgradeButton = [...nodeEl.querySelectorAll('button')].find(button => button.textContent === 'Upgrade composition')!
        expect(upgradeButton.hidden).toBe(false)
        upgradeButton.click()
        const upgradeDialog = document.querySelector('dialog')!
        expect(upgradeDialog.querySelector<HTMLInputElement>('input[type=text]')?.value).toBe('fixture/application')
        expect(upgrade).not.toHaveBeenCalled()
        upgradeDialog.querySelector<HTMLInputElement>('input[type=number]')!.value = '3'
        const confirmUpgrade = [...upgradeDialog.querySelectorAll('button')].find(button => button.textContent === 'Confirm upgrade')!
        confirmUpgrade.click()
        await vi.waitFor(() => expect(upgrade).toHaveBeenCalledWith('view-1', {
            pin: {
                entryId: 'fixture/application',
                revision: 3,
            },
            configuration: {},
        }))
    } finally {
        view.destroy()
        nodeEl.remove()
    }
})

it('preserves unavailable configuration and requests repair only with an explicitly chosen replacement pin', async () => {
    const node: CompositionCanvasNode = {
        type: 'composition',
        nodeId: 'missing-view',
        position: {
            x: 0,
            y: 0,
        },
        dimensions: {
            width: 200,
            height: 120,
        },
        composition: {
            pin: {
                entryId: 'fixture/application',
                revision: 1,
            },
            configuration: { label: 'Saved configuration' },
        },
    }
    const nodeEl = document.createElement('div')
    document.body.append(nodeEl)
    const shell = { create: () => ({
        nodeEl,
        frame: { setContent: (items: Node[]) => nodeEl.append(...items) },
    }) } as unknown as WorkspaceNodeShells
    const repair = vi.fn(async () => ({ status: 'accepted' }))
    const view = new WorkspaceCompositionNode(node, shell, async () => { throw new Error('Unavailable') }, {
        principalId: 'fixture',
        loadArtifact: async () => new Uint8Array(),
        preview: vi.fn(),
        invoke: vi.fn(),
        repair,
    })

    try {
        await vi.waitFor(() => expect(nodeEl.querySelector('button')?.hidden).toBe(false))
        expect(nodeEl.textContent).toContain('This content is unavailable.')
        nodeEl.querySelector('button')!.click()
        const dialog = document.querySelector('dialog')!
        expect(dialog.querySelector('textarea')?.value).toContain('Saved configuration')
        expect(repair).not.toHaveBeenCalled()
        dialog.querySelector<HTMLInputElement>('input[type=text]')!.value = 'fixture/replacement'
        dialog.querySelector<HTMLInputElement>('input[type=number]')!.value = '3'
        const confirm = [...dialog.querySelectorAll('button')].find(button => button.textContent === 'Confirm replacement')!
        confirm.click()
        await vi.waitFor(() => expect(repair).toHaveBeenCalledWith('missing-view', {
            pin: {
                entryId: 'fixture/replacement',
                revision: 3,
            },
            configuration: { label: 'Saved configuration' },
        }))
    } finally {
        view.destroy()
        nodeEl.remove()
    }
})
