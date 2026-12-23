import {
    describe,
    expect,
    it,
} from 'vitest'
import { configureShapeLibraryEndpoint } from './shape-library-endpoint.ts'

const configured = (
    environment: Parameters<typeof configureShapeLibraryEndpoint>[1],
    current?: string,
): string | undefined => {
    const runtime = { LIXPI_SHAPES_BASE_URL: current }
    configureShapeLibraryEndpoint(runtime, environment)

    return runtime.LIXPI_SHAPES_BASE_URL
}

describe('shape library endpoint', () => {
    it.each(['https://api.example.test', 'https://api.example.test/'])('reads charts from the API at %s in a production build', apiUrl => {
        expect(configured({
            PROD: true,
            VITE_API_URL: apiUrl,
        })).toBe('https://api.example.test/api/public/shape-library/')
    })

    it('keeps the proxied path in development', () => {
        expect(configured({
            PROD: false,
            VITE_API_URL: 'http://localhost:3005',
        })).toBeUndefined()
    })

    it('keeps the default path when the build names no API', () => void expect(configured({ PROD: true })).toBeUndefined())

    it('keeps an address the host page already set', () => {
        expect(configured(
            {
                PROD: true,
                VITE_API_URL: 'https://api.example.test',
            },
            'https://shapes.example.test/',
        )).toBe('https://shapes.example.test/')
    })
})
