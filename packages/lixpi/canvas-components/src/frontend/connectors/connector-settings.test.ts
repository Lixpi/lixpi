import {
    describe,
    expect,
    it,
} from 'vitest'
import {
    createCanvasConnectorSettings,
    createDiagramConnectorSettings,
} from './connector-settings.ts'

describe('diagram connector settings', () => {
    it('shares the package line and arrow defaults across workspace and diagram factories', () => {
        const workspace = createCanvasConnectorSettings()
        const compact = createDiagramConnectorSettings()
        const compactWithMarkers = createDiagramConnectorSettings({ markers: true })

        expect(workspace.scaling).toMatchObject({
            strokeWidth: 2,
            markerSize: 13.8,
            markerOffset: {
                source: 15,
                target: 15,
            },
            clickAreaWidth: 24,
        })
        expect(workspace.lineCurve).toBe('orthogonal')
        expect(compact).toMatchObject({
            lineCurve: 'bezier',
            scaling: {
                strokeWidth: workspace.scaling.strokeWidth,
                markerSize: workspace.scaling.markerSize,
                markerOffset: {
                    source: 0,
                    target: 0,
                },
                clickAreaWidth: 8,
            },
        })
        expect(compactWithMarkers.scaling).toMatchObject({
            markerSize: workspace.scaling.markerSize,
            markerOffset: {
                source: 6,
                target: 6,
            },
        })
    })
})
