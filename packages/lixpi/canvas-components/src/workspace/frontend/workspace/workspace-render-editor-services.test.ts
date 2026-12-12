import { describe, expect, it, vi } from 'vitest'
import {
    WorkspaceRenderEditorEnvironment,
    type WorkspaceRenderEditorOptions,
} from './workspace-render-editor-services.ts'

const options = (): WorkspaceRenderEditorOptions => ({
    document: {} as Document,
    assets: [{
        asset: { assetId: 'image-1' },
        documents: {},
        media: {
            name: 'preview',
            mimeType: 'image/png',
            bytes: new Uint8Array([1, 2, 3]),
        },
    }] as WorkspaceRenderEditorOptions['assets'],
    settings: {} as WorkspaceRenderEditorOptions['settings'],
    models: [],
    capabilities: {
        shared: { list: () => [] },
        frontend: { require: () => { throw new Error('not installed') } },
        ensureStyles: () => {},
        icon: () => '',
    } as unknown as WorkspaceRenderEditorOptions['capabilities'],
    onError: vi.fn(),
})

describe('WorkspaceRenderEditorEnvironment', () => {
    it('resolves authorized rendition URLs without a request and revokes them on destroy', async () => {
        const environment = new WorkspaceRenderEditorEnvironment(options())
        const url = environment.mediaUrl('image-1')
        expect(url.startsWith('blob:')).toBe(true)
        expect(await environment.services.media.resolveUrl('/api/assets/image-1/renditions/original')).toBe(url)
        expect(await environment.services.media.resolveUrl(url)).toBe(url)
        const revoke = vi.spyOn(URL, 'revokeObjectURL')
        environment.destroy()
        environment.destroy()
        expect(revoke).toHaveBeenCalledExactlyOnceWith(url)
        expect(() => environment.mediaUrl('image-1')).toThrow('CANVAS_RENDER_INPUT_UNAVAILABLE')
        revoke.mockRestore()
    })

    it.each([
        'https://untrusted.example/image.png',
        '/api/assets/not-authorized/renditions/preview',
        'blob:some-other-job',
        'data:image/svg+xml;base64,PHN2Zz4=',
    ])('records unresolved resource failure for the export barrier: %s', async source => {
        const input = options()
        const environment = new WorkspaceRenderEditorEnvironment(input)
        await expect(environment.services.media.resolveUrl(source)).rejects.toThrow('CANVAS_RENDER_INPUT_UNAVAILABLE')
        expect(input.onError).toHaveBeenCalled()
        expect(() => environment.assertReady()).toThrow('CANVAS_RENDER_INPUT_UNAVAILABLE')
        environment.destroy()
    })

    it('refuses interactive editor controls in a frozen renderer', () => {
        const environment = new WorkspaceRenderEditorEnvironment(options())
        expect(() => environment.services.models.getMediaGenerationConfigMatrix()).toThrow('CANVAS_RENDER_INPUT_UNAVAILABLE')
        environment.destroy()
    })
})

