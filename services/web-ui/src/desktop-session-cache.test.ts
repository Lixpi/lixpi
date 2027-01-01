import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'

import { createDesktopSessionCache } from './desktop-session-cache.ts'

const makeWindow = (
    marker?: string,
    invoke?: ReturnType<typeof vi.fn>,
    isTopLevel = true,
): Window => {
    const target = {
        document: {
            documentElement: {
                dataset: { desktopSession: marker },
            },
        },
        __TAURI_INTERNALS__: invoke ? { invoke } : undefined,
        get top() {
            return isTopLevel ? target : null
        },
    }

    return target as unknown as Window
}

describe('desktop session cache bridge', () => {
    it('requires the desktop marker, the native bridge, and the top-level window', () => {
        const invoke = vi.fn()
        expect(createDesktopSessionCache(makeWindow(undefined, invoke))).toBeUndefined()
        expect(createDesktopSessionCache(makeWindow('false', invoke))).toBeUndefined()
        expect(createDesktopSessionCache(makeWindow('true'))).toBeUndefined()
        expect(createDesktopSessionCache(makeWindow('true', invoke, false))).toBeUndefined()
        expect(invoke).not.toHaveBeenCalled()
    })

    it('maps each cache operation to the native desktop session command', async () => {
        const invoke = vi.fn()
            .mockResolvedValueOnce('synthetic-entry')
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(['session-key'])
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null)
        const cache = createDesktopSessionCache(makeWindow('true', invoke))!

        await expect(cache.get('session-key')).resolves.toBe('synthetic-entry')
        await expect(cache.get('missing')).resolves.toBeNull()
        await expect(cache.keys()).resolves.toEqual(['session-key'])
        await cache.set('session-key', 'replacement')
        await cache.remove('session-key')

        expect(invoke.mock.calls).toEqual([
            ['desktop_session', {
                operation: 'get',
                key: 'session-key',
            }],
            ['desktop_session', {
                operation: 'get',
                key: 'missing',
            }],
            ['desktop_session', { operation: 'keys' }],
            ['desktop_session', {
                operation: 'set',
                key: 'session-key',
                value: 'replacement',
            }],
            ['desktop_session', {
                operation: 'remove',
                key: 'session-key',
            }],
        ])
    })
})
