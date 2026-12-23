import { readFileSync } from 'node:fs'
import {
    describe,
    expect,
    it,
} from 'vitest'

const packageRoot = new URL('../', import.meta.url)

// Follows relative imports and re-exports, as a runtime loading the file would.
const collectModules = (entry: URL): string[] => {
    const modules = new Set([entry.href])

    // A set also visits the entries added while it is being iterated.
    for (const module of modules) {
        if (!module.endsWith('.ts'))
            continue

        const source = readFileSync(new URL(module), 'utf8')

        for (const [, specifier] of source.matchAll(/(?:from|import) '(\.{1,2}\/[^']+)'/g))
            modules.add(new URL(specifier!, module).href)
    }

    return [...modules]
        .filter(module => module.startsWith(packageRoot.href))
        .map(module => module.slice(packageRoot.href.length))
}

// =============================================================================
// PACKAGE ENTRY
// =============================================================================

describe('constants package entry', () => {
    it('loads the registry client without any chart source data', () => {
        const modules = collectModules(new URL('index.ts', packageRoot))
        const chartModules = modules.filter(module => module.startsWith('chart'))

        expect(chartModules.toSorted()).toEqual([
            'chart-example-details/detail.ts',
            'chart-example-details/registry.ts',
            'chart.ts',
        ])
    })
})
