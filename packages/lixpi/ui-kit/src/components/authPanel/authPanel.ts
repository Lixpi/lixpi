import { html } from '@lixpi/ui-primitives/dom'
import { createButton } from '../button/button.ts'
import { documentTheme } from '@lixpi/themes/browser'
import {
    createShiftingGradientBackground,
    type ShiftingGradientBackground,
} from '@lixpi/ui-primitives/gradients'

export type AuthPanelAction = {
    label: string
    onClick: () => void
    secondary?: boolean
}

export type AuthPanelConfig = {
    actions: AuthPanelAction[]
    brand: string
    content?: HTMLElement
    description: string
    logo?: string
    message?: string
    mountIllustration?: (root: HTMLElement) => () => void
    title: string
    variant?: 'default' | 'workspace'
}

// Shared presentation for authentication and account setup. The host owns
// authentication, navigation and any decision about application access.
export class AuthPanel {
    readonly dom: HTMLElement
    private readonly buttons: HTMLButtonElement[]
    private background: ShiftingGradientBackground
    private readonly removeIllustration?: () => void
    private readonly themeObserver: MutationObserver

    constructor(config: AuthPanelConfig) {
        const illustration = config.variant === 'workspace'
            && config.mountIllustration
            ? html`
                <div
                    className="auth-panel-illustration"
                    aria-hidden="true"
                    inert
                ></div>
            ` as HTMLElement
            : null

        this.buttons = config.actions.map(
            action => createButton({
                label: action.label,
                variant: action.secondary ? 'secondary' : 'primary',
                size: 'xxx-large',
                className: 'auth-panel-button',
                onClick: action.onClick,
            }).element,
        )
        this.dom = html`
            <section
                className="auth-panel"
                data-variant=${config.variant ?? 'default'}
                aria-label=${config.title}
                tabindex="-1"
            >
                ${illustration}
                <div className="auth-panel-main">
                    <div className="auth-panel-mobile-brand">${config.brand}</div>
                    <div className="auth-panel-content">
                        <p className="auth-panel-eyebrow">${config.variant === 'workspace' ? 'YOUR RESEARCH COMPANION' : 'YOUR CREATIVE WORKSPACE'}</p>
                        <h1 className="auth-panel-title">${config.title}</h1>
                        <p className="auth-panel-description">${config.description}</p>
                        ${
                            config.message ? html`
                                <p
                                    className="auth-panel-notice"
                                    role="status"
                                >${config.message}</p>
                            ` : null
                        }
                        ${config.content ?? null}
                        <div className="auth-panel-actions">${this.buttons}</div>
                    </div>
                    ${
                        config.variant !== 'workspace' ? html`
                            <p className="auth-panel-footer">Your ideas. Room to grow.</p>
                        ` : null
                    }
                </div>
                <aside
                    className="auth-panel-brand"
                    aria-label=${config.brand}
                >
                    <div className="auth-panel-brand-content">
                        <div className="auth-panel-brand-mark">
                            ${
                                config.logo ? html`
                                    <span
                                        className="auth-panel-logo"
                                        aria-hidden="true"
                                        innerHTML=${config.logo}
                                    ></span>
                                ` : null
                            }
                            <span className="auth-panel-wordmark">${config.brand}</span>
                        </div>
                        ${
                            config.variant !== 'workspace' ? html`
                                <p className="auth-panel-brand-caption">A little space for your next big idea.</p>
                            ` : null
                        }
                    </div>
                </aside>
            </section>
        ` as HTMLElement

        if (illustration)
            this.removeIllustration = config.mountIllustration?.(illustration)

        const brand = this.dom.querySelector<HTMLElement>('.auth-panel-brand')!
        const document = this.dom.ownerDocument
        let preset = documentTheme(document)
        const paintBrand = () =>
            createShiftingGradientBackground(
                brand,
                {
                    colors: [...preset.components.authPanel.brandGradient],
                },
            )

        this.background = paintBrand()
        // The brand is canvas-rendered, so switching device appearance while
        // signed out needs a new palette alongside the CSS update.
        this.themeObserver = new MutationObserver(() => {
            const next = documentTheme(document)

            if (next === preset)
                return

            preset = next
            this.background.destroy()
            this.background = paintBrand()
        })
        this.themeObserver.observe(
            document.documentElement,
            {
                attributeFilter: ['data-color-theme'],
            },
        )
    }

    setBusy(busy: boolean): void {
        for (const button of this.buttons)
            button.disabled = busy

        if (busy)
            this.dom.setAttribute('aria-busy', 'true')
        else
            this.dom.removeAttribute('aria-busy')
    }

    destroy(): void {
        this.removeIllustration?.()
        this.themeObserver.disconnect()
        this.background.destroy()
        this.dom.remove()
    }
}
