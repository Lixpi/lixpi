import {
    describe,
    expect,
    it,
    vi,
    afterEach,
} from 'vitest'

import { createDefaultCapabilityModuleCatalog } from './installed-capabilities.ts'

describe('installed Capability composition', () => {
    afterEach(() => vi.unstubAllGlobals())

    it('installs first-class modules with their internal Skill and Tool packages', () => {
        vi.stubGlobal('dynamoDBService', {})
        const catalog = createDefaultCapabilityModuleCatalog({})

        expect(catalog.listModuleIds()).toEqual(['media-pipeline', 'workspace-canvas'])
        expect(catalog.listAgentTools().map(tool => tool.name)).toEqual(expect.arrayContaining([
            'inspect_canvas', 'navigate_canvas', 'edit_canvas_geometry', 'edit_canvas_document',
            'get_composition', 'search_compositions', 'save_composition_draft', 'publish_composition',
            'test_composition', 'set_composition_audience', 'preview_composition_pruning', 'prune_composition',
            'destroy_composition_volumes', 'destroy_composition_workload', 'launch_composition',
            'preview_composition_launch', 'stop_composition_workload', 'upgrade_composition_workload',
        ]))
        expect(catalog.getModule('media-pipeline')?.tools?.map(tool => tool.capabilityId)).toEqual([
            'global.get-pipeline', 'global.save-pipeline', 'global.save-pipeline-matrix', 'global.prepare-pipeline-matrix', 'global.submit-pipeline', 'global.retry-pipeline',
        ])
        expect(catalog.getExtension('media-pipeline', 'operations')).toMatchObject({
            advance: expect.any(Function),
            cancel: expect.any(Function),
        })
    })
})
