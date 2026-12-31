import { defineConfig } from 'vitest/config'

export default defineConfig({
    test: {
        environment: 'node',
        include: [
            'src/auth.test.ts',
            'src/catalog/**/*.test.ts',
            'src/examples/**/*.test.ts',
            'src/charts/**/*.test.ts',
            'src/product/**/*.test.ts',
            'src/shapes/**/*.test.ts',
            'src/building-blocks/**/*.test.ts',
            'packages/lixpi/svg-shapes-library/src/**/*.test.ts',
        ],
    },
})
