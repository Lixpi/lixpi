import { themeFirstPaint } from '@lixpi/themes/first-paint'
import { createWebClientViteConfig } from '@lixpi/web-client-service-factory/vite'

export default createWebClientViteConfig({
    overrides: { plugins: [themeFirstPaint()] },
    workspacePackages: [
        '@lixpi/constants',
        '@lixpi/user-portal',
        '@lixpi/nats-service',
        '@lixpi/ui-kit-gentelella',
        '@lixpi/ui-primitives',
        '@lixpi/svg-primitives',
    ],
})
