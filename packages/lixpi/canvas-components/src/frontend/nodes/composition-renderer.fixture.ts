import {
    type CompositionManifest,
} from '@lixpi/svg-shapes-library/compositions'

export const compositionFixture: CompositionManifest = {
    schemaVersion: 1,
    pin: {
        entryId: 'fixture/layout',
        revision: 1,
    },
    name: 'Fixture',
    description: 'Native composition fixture',
    requires: {
        primitives: ['stack', 'text', 'artwork', 'facts'],
        capabilities: [],
    },
    configuration: {
        title: {
            type: 'string',
            required: true,
        },
        subtitle: { type: 'string' },
        description: { type: 'text' },
        detail: { type: 'string' },
        icon: { type: 'artwork' },
        metadata: { type: 'facts' },
        appearance: { type: 'appearance' },
    },
    ports: [],
    dependencies: [],
    layout: {
        type: 'stack',
        surface: 'card',
        label: {
            bind: 'configuration',
            name: 'title',
        },
        description: {
            bind: 'configuration',
            name: 'detail',
        },
        appearance: {
            bind: 'configuration',
            name: 'appearance',
        },
        children: [
            {
                type: 'stack',
                surface: 'header',
                direction: 'row',
                children: [
                    {
                        type: 'artwork',
                        value: {
                            bind: 'configuration',
                            name: 'icon',
                        },
                    },
                    {
                        type: 'text',
                        role: 'title',
                        value: {
                            bind: 'configuration',
                            name: 'title',
                        },
                    },
                    {
                        type: 'text',
                        role: 'subtitle',
                        value: {
                            bind: 'configuration',
                            name: 'subtitle',
                        },
                    },
                ],
            },
            {
                type: 'stack',
                surface: 'body',
                children: [
                    {
                        type: 'text',
                        role: 'body',
                        value: {
                            bind: 'configuration',
                            name: 'description',
                        },
                    },
                    {
                        type: 'facts',
                        value: {
                            bind: 'configuration',
                            name: 'metadata',
                        },
                    },
                ],
            },
        ],
    },
    examples: [],
}
