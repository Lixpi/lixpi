import {
    lixpiLightTheme,
    oneDarkProMarianaTheme,
    themePresets,
} from './index.ts'
import {
    appearanceCookie,
    appearanceParameter,
    systemSchemeQuery,
} from './startup-preference.ts'

// This is a classic, parser-blocking script. It needs no module, stylesheet,
// authentication response or network request to choose the initial surface.
const schemes = Object.fromEntries(
    themePresets.map(theme => [theme.name, theme.colorScheme]),
)

const startupScript = `(() => {
    const root = document.documentElement
    const schemes = ${JSON.stringify(schemes)}
    const valid = value => value === 'system' || Object.hasOwn(schemes, value)
    const url = new URL(location.href)
    const hint = url.searchParams.get('${appearanceParameter}')
    let preference = hint
    if (hint !== null) {
        url.searchParams.delete('${appearanceParameter}')
        try {
            history.replaceState(history.state, '', url.href)
        } catch {}
    }
    if (!valid(preference)) {
        try {
            preference = document.cookie.split('; ').find(item => item.startsWith('${appearanceCookie}='))?.split('=')[1]
        } catch {}
    }
    if (!valid(preference)) {
        try {
            preference = localStorage.getItem('${appearanceCookie}')
        } catch {}
    }
    if (!valid(preference)) {
        preference = 'system'
        if (root.dataset.titleBar === 'overlay') {
            let scheme
            try {
                scheme = sessionStorage.getItem('lixpi:desktop-startup-scheme')
            } catch {}
            if (scheme !== 'light' && scheme !== 'dark')
                scheme = root.dataset.desktopStartupScheme
            if (scheme === 'dark')
                preference = '${oneDarkProMarianaTheme.name}'
            else if (scheme === 'light')
                preference = '${lixpiLightTheme.name}'
        }
    }
    const system = matchMedia('${systemSchemeQuery}')
    const apply = () => {
        const name = root.dataset.themePreference === 'system'
            ? system.matches ? '${oneDarkProMarianaTheme.name}' : '${lixpiLightTheme.name}'
            : root.dataset.themePreference
        root.dataset.colorTheme = name
        root.dataset.theme = schemes[name]
    }
    root.dataset.themePreference = preference
    apply()
    system.addEventListener('change', apply)
})()`

// Only the critical page roles are needed before the full Sass bundle arrives.
const startupStyles = themePresets.map(
    theme => `
        :where(:root)[data-color-theme="${theme.name}"] {
            --theme-background: ${theme.surface.page};
            --theme-text: ${theme.text.body};
            color-scheme: ${theme.colorScheme};
            background-color: var(--theme-background);
            color: var(--theme-text);
        }`,
).join('')

export const themeFirstPaint = () => ({
    name: 'lixpi-theme-first-paint',
    transformIndexHtml: {
        order: 'post' as const,
        handler: (html: string): string => html.replace(
            /<meta\s+charset=["']?utf-8["']?\s*\/?>/iu,
            `$&<script>${startupScript}</script><style>${startupStyles}</style>`,
        ),
    },
})
