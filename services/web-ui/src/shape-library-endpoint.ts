type ShapeLibraryRuntime = { LIXPI_SHAPES_BASE_URL?: string }

type ShapeLibraryEnvironment = {
    PROD: boolean
    VITE_API_URL?: string
}

// A production build is static files whose host answers unknown paths with the
// page itself, so charts are read from the API there. The development server
// proxies the default path. An address set by the host page always wins.
export const configureShapeLibraryEndpoint = (
    runtime: ShapeLibraryRuntime,
    environment: ShapeLibraryEnvironment,
): void => {
    const {
        PROD,
        VITE_API_URL,
    } = environment

    if (
        !PROD
        || !VITE_API_URL
    )
        return

    runtime.LIXPI_SHAPES_BASE_URL ??= `${VITE_API_URL.replace(/\/$/, '')}/api/public/shape-library/`
}
