import {
    describe,
    expect,
    it,
} from 'vitest'
import { validateJsonSchemaValue } from '../../../shared/capability-json-schema.ts'
import { createCanvasAgentTools } from './canvas-agent-tools.ts'

describe('edit_canvas_connection tool contract', () => {
    const tool = createCanvasAgentTools(async () => {
        throw new Error('The schema test never runs a tool')
    }).find(candidate => candidate.name === 'edit_canvas_connection')
    const connect = {
        action: 'connect',
        sourceNodeId: 'a',
        targetNodeId: 'b',
    }

    it('accepts a connection with only its two node IDs and limits handles to node sides', () => {
        expect(validateJsonSchemaValue(tool?.schema, connect).valid).toBe(true)
        expect(validateJsonSchemaValue(tool?.schema, {
            ...connect,
            sourceHandle: 'bottom',
            targetHandle: 'top',
        }).valid).toBe(true)
        expect(validateJsonSchemaValue(tool?.schema, {
            ...connect,
            sourceHandle: 'edge:1:source',
        }).valid).toBe(false)
    })

    it('accepts only the two workspace connector styles while preserving the default', () => {
        for (const pathType of ['horizontal-bezier', 'orthogonal'])
            expect(validateJsonSchemaValue(tool?.schema, {
                ...connect,
                pathType,
            }).valid).toBe(true)

        for (const pathType of ['straight', 'bezier', 'smoothstep'])
            expect(validateJsonSchemaValue(tool?.schema, {
                ...connect,
                pathType,
            }).valid).toBe(false)

        expect(validateJsonSchemaValue(tool?.schema, connect).valid).toBe(true)
    })

    const appearance = {
        marker: 'none',
        markerStart: 'arrowhead',
        markerEnd: 'none',
        markerSize: 4,
        markerOffset: { target: 0 },
        arrowSize: 4,
        arrowhead: 'none',
        strokeWidth: 8,
        lineStyle: 'dashed',
        style: { markerSize: 4 },
        data: { markerSize: 4 },
    }

    it.each(Object.entries(appearance))('rejects %s on every connection action', (field, value) => {
        for (const base of [connect, {
            action: 'update',
            edgeId: 'edge',
        }, {
            action: 'disconnect',
            edgeId: 'edge',
        }]) {
            expect(validateJsonSchemaValue(tool?.schema, base).valid, base.action).toBe(true)
            expect(validateJsonSchemaValue(tool?.schema, {
                ...base,
                [field]: value,
            }).valid, base.action).toBe(false)
        }
    })

    it('offers no arrowhead setting in any canvas tool', () => {
        const propertyNames = (value: unknown): string[] => {
            if (
                !value
                || typeof value !== 'object'
            )
                return []

            if (Array.isArray(value))
                return value.flatMap(propertyNames)

            return Object.entries(value).flatMap(([key, child]) => [
                ...(key === 'properties' ? Object.keys(child as object) : []),
                ...propertyNames(child),
            ])
        }

        for (const candidate of createCanvasAgentTools(async () => {
            throw new Error('The schema test never runs a tool')
        }))
            expect(
                propertyNames(candidate.schema).filter(name => /marker|arrow/i.test(name)),
                candidate.name,
            ).toEqual([])
    })
})
