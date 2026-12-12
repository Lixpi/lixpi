import { createWebClientViteConfig } from '@lixpi/web-client-service-factory/vite'

export default createWebClientViteConfig({
    workspacePackages: [
        '@lixpi/canvas-engine',
        '@lixpi/canvas-components',
        '@lixpi/capability-system',
        '@lixpi/constants',
        '@lixpi/debug-tools',
        '@lixpi/prosemirror',
        '@lixpi/prosemirror-themes',
        '@lixpi/svg-shapes-library',
        '@lixpi/themes',
        '@lixpi/ui-kit',
        '@lixpi/ui-primitives',
        '@lixpi/svg-primitives',
    ],
    overrides: {
        server: {
            port: 3003,
            allowedHosts: ['lixpi-documentation'],
            proxy: {
                '/shape-library': {
                    target: 'http://lixpi-svg-shapes:3004',
                    rewrite: path => path.replace(/^\/shape-library/, ''),
                },
            },
            watch: {
                interval: 300,
                binaryInterval: 600,
            },
        },
        build: {
            target: 'esnext',
        },
    },
})
