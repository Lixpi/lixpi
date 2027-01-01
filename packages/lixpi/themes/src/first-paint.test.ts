import { runInNewContext } from 'node:vm'
import {
    describe,
    expect,
    it,
} from 'vitest'
import { themeFirstPaint } from './first-paint.ts'
import {
    accountThemePreference,
    ApplicationThemeBinding,
} from './application-theme-binding.ts'
import {
    lixpiLightTheme,
    oneDarkProMarianaTheme,
} from './index.ts'
import {
    appearanceCookie,
    appearanceParameter,
} from './startup-preference.ts'

const html = themeFirstPaint().transformIndexHtml.handler(
    '<html><head><meta charset="UTF-8" /><link rel="stylesheet"></head><body></body></html>',
)
const start = ({
    preference = '',
    query = '',
    dark = false,
    blocked = false,
    desktop = false,
    nativeScheme = '',
    sessionScheme = '',
    localPreference = '',
} = {}) => {
    const dataset: Record<string, string> = { desktopStartupScheme: nativeScheme }

    if (desktop)
        dataset.titleBar = 'overlay'

    const location = new URL(`https://localhost/?route=profile${query}`)
    const system = {
        matches: dark,
        addEventListener: () => {},
        removeEventListener: () => {},
    }
    const document = {
        documentElement: { dataset },
        location,
        defaultView: { matchMedia: () => system },
        cookie: `other=1; ${appearanceCookie}=${preference}`,
    }

    if (blocked)
        Object.defineProperty(document, 'cookie', {
            get: () => {
                throw new Error('Storage blocked')
            },
        })

    runInNewContext(html.split('<script>')[1].split('</script>')[0], {
        document,
        URL,
        location,
        history: {
            replaceState: (_state: unknown, _title: string, url: string) => void (location.href = url),
        },
        matchMedia: () => system,
        localStorage: { getItem: () => localPreference },
        sessionStorage: { getItem: () => sessionScheme },
    })

    return {
        dataset,
        location,
        document: document as unknown as Document,
    }
}

describe('first paint', () => {
    it('chooses the preset and paints the page before any external CSS or app code', () => {
        expect(html.indexOf('<script>')).toBeLessThan(html.indexOf('<style>'))
        expect(html.indexOf('</style>')).toBeLessThan(html.indexOf('<link'))

        for (const theme of [lixpiLightTheme, oneDarkProMarianaTheme]) {
            expect(html).toContain(`--theme-background: ${theme.surface.page}`)
            expect(start({
                preference: theme.name,
                dark: theme.colorScheme !== 'dark',
            }).dataset).toMatchObject({
                colorTheme: theme.name,
                theme: theme.colorScheme,
            })
        }
    })

    it('respects the device and desktop reload when storage is missing or blocked', () => {
        expect(start({
            dark: true,
            blocked: true,
        }).dataset.theme).toBe('dark')
        expect(start({
            desktop: true,
            sessionScheme: 'dark',
        }).dataset.theme).toBe('dark')
        expect(start({ preference: 'system' }).dataset.theme).toBe('light')
        expect(start({
            preference: 'constructor',
            dark: true,
        }).dataset.theme).toBe('dark')
    })

    it('uses the native scheme for a fresh desktop launch and ignores it in a browser', () => {
        expect(start({
            desktop: true,
            nativeScheme: 'dark',
        }).dataset.theme).toBe('dark')
        expect(start({
            desktop: true,
            nativeScheme: 'light',
            dark: true,
        }).dataset.theme).toBe('light')
        expect(start({ nativeScheme: 'dark' }).dataset.theme).toBe('light')
        expect(start({
            desktop: true,
            nativeScheme: 'system',
            dark: true,
        }).dataset.theme).toBe('dark')
    })

    it('prefers query, cookie, local storage, and session hints over the native scheme', () => {
        expect(start({
            desktop: true,
            nativeScheme: 'dark',
            query: `&${appearanceParameter}=${lixpiLightTheme.name}`,
        }).dataset.theme).toBe('light')
        expect(start({
            desktop: true,
            nativeScheme: 'dark',
            preference: lixpiLightTheme.name,
        }).dataset.theme).toBe('light')
        expect(start({
            desktop: true,
            nativeScheme: 'dark',
            localPreference: lixpiLightTheme.name,
        }).dataset.theme).toBe('light')
        expect(start({
            desktop: true,
            nativeScheme: 'dark',
            sessionScheme: 'light',
        }).dataset.theme).toBe('light')
        expect(start({
            desktop: true,
            nativeScheme: 'dark',
            preference: 'system',
        }).dataset.theme).toBe('light')
    })

    it('consumes only a registered handoff preference and leaves routing intact', () => {
        const {
            dataset,
            location,
        } = start({
            preference: lixpiLightTheme.name,
            query: `&${appearanceParameter}=${oneDarkProMarianaTheme.name}#profile`,
        })
        expect(dataset.theme).toBe('dark')
        expect(location.search).toBe('?route=profile')
        expect(location.hash).toBe('#profile')
    })

    it('keeps startup and signed-out screens themed while the user store is empty', () => {
        const {
            document,
            dataset,
        } = start({ preference: oneDarkProMarianaTheme.name })
        let publish: (value?: string) => void = () => {}
        const binding = new ApplicationThemeBinding({
            document,
            subscribePreference: listener => {
                publish = listener
                publish(accountThemePreference({ userId: '' }))

                return () => {}
            },
        })
        expect(dataset.theme).toBe('dark')
        publish(accountThemePreference({ userId: 'other' }))
        expect(dataset.theme).toBe('light')
        publish(oneDarkProMarianaTheme.name)
        publish()
        binding.destroy()
        expect(dataset.theme).toBe('dark')
        expect(document.cookie).toContain(`${appearanceCookie}=${oneDarkProMarianaTheme.name};`)
    })
})
