import {
    isThemePreference,
    type ApplicationTheme,
} from './index.ts'
import {
    appearanceCookie,
    resolveThemePreference,
    systemSchemeQuery,
} from './startup-preference.ts'

export {
    accountThemePreference,
    documentTheme,
    withThemePreference,
} from './startup-preference.ts'

type ApplicationThemeBindingConfig = {
    document?: Document
    subscribePreference: (listener: (preference?: string) => void) => () => void
    onChange?: (theme: ApplicationTheme) => void
}

export class ApplicationThemeBinding {
    private readonly root: HTMLElement
    private readonly systemScheme?: MediaQueryList
    private readonly unsubscribe: () => void
    private readonly previousTheme?: string
    private readonly previousScheme?: string
    private readonly startupPreference?: string
    private preference?: string
    private applied?: ApplicationTheme
    private savedPreference?: string

    constructor(private readonly config: ApplicationThemeBindingConfig) {
        const document = config.document ?? globalThis.document
        this.root = document.documentElement
        this.previousTheme = this.root.dataset.colorTheme
        this.previousScheme = this.root.dataset.theme
        this.startupPreference = this.root.dataset.themePreference
        this.preference = this.startupPreference ?? this.previousTheme
        this.systemScheme = document.defaultView?.matchMedia?.(systemSchemeQuery)
        this.systemScheme?.addEventListener('change', this.apply)
        this.unsubscribe = config.subscribePreference(preference => {
            // An empty store during startup or logout must not reset the page.
            if (
                isThemePreference(preference)
                && preference !== this.savedPreference
            ) {
                this.preference = preference
                this.savedPreference = preference

                if (this.startupPreference) {
                    this.root.dataset.themePreference = preference

                    // A desktop webview may have no cookie jar for its custom scheme.
                    try {
                        document.defaultView?.localStorage.setItem(appearanceCookie, preference)
                    } catch {}

                    try {
                        const secure = document.location.protocol === 'https:' ? '; Secure' : ''
                        document.cookie = `${appearanceCookie}=${preference}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`
                    } catch {}
                }
            }

            this.apply()
        })
    }

    private readonly apply = (): void => {
        const preset = resolveThemePreference(this.preference, this.systemScheme?.matches ?? false)

        if (this.applied === preset)
            return

        this.applied = preset
        this.root.dataset.colorTheme = preset.name
        this.root.dataset.theme = preset.colorScheme
        this.config.onChange?.(preset)
    }

    destroy(): void {
        this.unsubscribe()
        this.systemScheme?.removeEventListener('change', this.apply)

        // The HTML owns the whole-page theme, including the signed-out view.
        if (this.startupPreference)
            return

        if (this.previousTheme === undefined)
            delete this.root.dataset.colorTheme
        else
            this.root.dataset.colorTheme = this.previousTheme

        if (this.previousScheme === undefined)
            delete this.root.dataset.theme
        else
            this.root.dataset.theme = this.previousScheme

        this.config.onChange?.(
            resolveThemePreference(this.previousTheme, this.systemScheme?.matches ?? false),
        )
    }
}
