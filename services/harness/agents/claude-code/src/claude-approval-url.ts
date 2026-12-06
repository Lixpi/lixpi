export const approvalUrl = (value: unknown): string | undefined => {
    if (
        typeof value !== 'string'
        || value.length > 8192
    )
        return undefined

    let url: URL

    try {
        url = new URL(value)
    } catch {
        return undefined
    }

    if (
        url.href !== value
        || url.origin !== 'https://claude.com'
        || url.pathname !== '/cai/oauth/authorize'
        || url.username !== ''
        || url.password !== ''
        || url.hash !== ''
        || url.searchParams.getAll('redirect_uri').length !== 1
        || url.searchParams.get('redirect_uri') !== 'https://platform.claude.com/oauth/code/callback'
        || !url.searchParams.get('state')
        || !url.searchParams.get('code_challenge')
    )
        return undefined

    return value
}
