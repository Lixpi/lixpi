import {
    type AuthSessionCache,
} from '@lixpi/auth-client'

type SessionRequest =
    | {
        operation: 'get' | 'remove'
        key: string
    }
    | {
        operation: 'set'
        key: string
        value: string
    }
    | { operation: 'keys' }

type DesktopWindow = Window & {
    __TAURI_INTERNALS__?: {
        invoke: <T>(
            command: 'desktop_session',
            request: SessionRequest,
        ) => Promise<T>
    }
}

export const createDesktopSessionCache = (window: DesktopWindow): AuthSessionCache | undefined => {
    if (
        window.top !== window
        || window.document.documentElement.dataset.desktopSession !== 'true'
        || typeof window.__TAURI_INTERNALS__?.invoke !== 'function'
    )
        return undefined

    const tauri = window.__TAURI_INTERNALS__

    return {
        get: key => tauri.invoke(
            'desktop_session',
            {
                operation: 'get',
                key,
            },
        ),
        set: async (key, value) => void await tauri.invoke(
            'desktop_session',
            {
                operation: 'set',
                key,
                value,
            },
        ),
        remove: async key => void await tauri.invoke(
            'desktop_session',
            {
                operation: 'remove',
                key,
            },
        ),
        keys: () => tauri.invoke('desktop_session', { operation: 'keys' }),
    }
}
