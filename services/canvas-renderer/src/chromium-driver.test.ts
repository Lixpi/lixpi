import { describe, expect, it, vi } from 'vitest'
import { chromium, type Browser, type BrowserContext } from 'playwright-core'
import { type CanvasRenderWireInput } from '@lixpi/capability-system/workspace-canvas/render-contract'

import { ChromiumCanvasRenderDriver } from './chromium-driver.ts'

vi.mock('playwright-core', () => ({ chromium: { launch: vi.fn() } }))

describe('Canvas render context setup', () => {
    it('closes the browser on cancellation when the context has not opened', async () => {
        const opening = Promise.withResolvers<void>()
        const pending = Promise.withResolvers<BrowserContext>()
        const close = vi.fn(async () => pending.reject(new Error('Browser closed')))
        vi.mocked(chromium.launch).mockResolvedValue({
            newContext: () => {
                opening.resolve()

                return pending.promise
            },
            close,
        } as unknown as Browser)
        const input = {
            width: 1,
            height: 1,
        } as CanvasRenderWireInput
        const controller = new AbortController()
        const driver = new ChromiumCanvasRenderDriver()
        const result = driver.render(input, controller.signal, {})
        const rejected = expect(result).rejects.toThrow('Browser closed')

        await opening.promise
        controller.abort()

        await rejected
        expect(close).toHaveBeenCalledOnce()
    })
})
