export const safePath = (
    path: string,
    directory = false,
): boolean => {
    if (typeof path !== 'string')
        return false

    if (
        directory
        && path === '/'
    )
        return true

    if (
        !/^\/(?:skills|scratch)\/[a-zA-Z0-9_./-]*$/u.test(path)
        || path.length > 512
        || path.includes('//')
        || path.split('/').some(segment => segment === '.' || segment === '..')
    )
        return false

    return directory || !path.endsWith('/')
}
