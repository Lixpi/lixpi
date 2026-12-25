import {
    readdirSync,
    readFileSync,
} from 'node:fs'
import { resolve } from 'node:path'
import {
    describe,
    expect,
    it,
} from 'vitest'

const packageRoot = resolve(import.meta.dirname, '../../..')
const sourceRoot = resolve(packageRoot, 'src')
const serviceDefinition = /service-?(?:card|node)/iu

// Registry manifests define concrete compositions. This package only renders
// and mounts them, so a service card must not return as code, styles or exports.
describe('Composition ownership', () => {
    it('publishes the generic composition node and no service entrypoint', () => {
        const { exports } = JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8')) as {
            exports: Record<string, unknown>
        }

        expect(exports['./nodes/composition-node']).toBe('./src/frontend/nodes/composition-node.ts')
        expect(Object.entries(exports).filter(([name, target]) =>
            name === './nodes/service' || serviceDefinition.test(`${name} ${JSON.stringify(target)}`))).toEqual([])
    })

    it('contains no service card implementation or styles', () => {
        const offenders = readdirSync(sourceRoot, {
            encoding: 'utf8',
            recursive: true,
        }).filter(path => /\.(?:ts|scss)$/u.test(path) && path !== 'frontend/nodes/composition-boundary.test.ts').filter(
            path => serviceDefinition.test(path) || serviceDefinition.test(readFileSync(resolve(sourceRoot, path), 'utf8')),
        )

        expect(offenders).toEqual([])
    })
})
