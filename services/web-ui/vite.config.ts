import { themeFirstPaint } from '@lixpi/themes/first-paint'
import { createWebClientViteConfig } from '@lixpi/web-client-service-factory/vite'

export default createWebClientViteConfig({
    workspacePackages: [
        '@lixpi/capability-system',
        '@lixpi/canvas-engine',
        '@lixpi/canvas-components',
        '@lixpi/constants',
        '@lixpi/nats-service',
        '@lixpi/prosemirror',
        '@lixpi/ui-kit',
        '@lixpi/ui-primitives',
        '@lixpi/svg-primitives',
    ],
    overrides: {
        plugins: [themeFirstPaint()],
        server: {
            proxy: {
                '/shape-library/compositions/charts/': {
                    target: 'http://lixpi-svg-shapes:3004',
                    rewrite: path => path.slice('/shape-library'.length),
                },
            },
        },
    },
})
