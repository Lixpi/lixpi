import {
    getTheme,
    isThemePreference,
    lixpiLightTheme,
    oneDarkProMarianaTheme,
    type ApplicationTheme,
} from './index.ts'

// One non-identifying preference is shared by the local workspace and portal ports.
export const appearanceCookie = 'lixpi-appearance'
export const appearanceParameter = 'lixpi_appearance'
export const systemSchemeQuery = '(prefers-color-scheme: dark)'

// The empty user store represents pending authentication. Once a user is
// known, an unset appearance means the same default as the account form.
export const accountThemePreference = (user: {
    userId: string
    preferences?: { appearance?: string }
}): string | undefined => user.preferences?.appearance ?? (user.userId ? lixpiLightTheme.name : undefined)

export const resolveThemePreference = (
    preference: unknown,
    dark: boolean,
): ApplicationTheme => {
    if (preference === 'system')
        return dark ? oneDarkProMarianaTheme : lixpiLightTheme

    return isThemePreference(preference) ? getTheme(preference) : lixpiLightTheme
}

export const documentTheme = (document: Document): ApplicationTheme => resolveThemePreference(
    document.documentElement.dataset.colorTheme,
    document.defaultView?.matchMedia?.(systemSchemeQuery).matches ?? false,
)

// Different hosts cannot share the cookie. Carry only a registered preference
// alongside the navigation, so the receiver can paint before resuming auth.
export const withThemePreference = (destination: string): string => {
    if (typeof document === 'undefined')
        return destination

    const preference = document.documentElement.dataset.themePreference

    if (!isThemePreference(preference))
        return destination

    const url = new URL(destination)

    if (url.hostname !== document.location.hostname)
        url.searchParams.set(appearanceParameter, preference)

    return url.href
}
