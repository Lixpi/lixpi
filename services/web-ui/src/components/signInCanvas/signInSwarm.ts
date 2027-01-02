import { createSwarmExtension } from '@lixpi/canvas-components/effects/swarm'

// The first five agents form the fan. Their positions then open into the full swarm.
export const createSignInSwarm = () =>
    createSwarmExtension({
        previewMotion: import.meta.env.DEV,
        agents: [
            {
                label: 'Claude Code',
                color: '#ff9856',
                enter: 0,
                fan: {
                    x: -337,
                    y: 0,
                },
                expanded: {
                    x: -426,
                    y: 0,
                },
            },
            {
                label: 'Codex',
                color: '#5a9aff',
                enter: 0.37,
                fan: {
                    x: 273,
                    y: -231,
                },
                expanded: {
                    x: 210,
                    y: -204,
                },
            },
            {
                label: 'WorkBuddy',
                color: '#1acfc0',
                enter: 0.48,
                fan: {
                    x: 415,
                    y: -73,
                },
                expanded: {
                    x: 413,
                    y: -82,
                },
            },
            {
                label: 'DeepSeek Harness',
                color: '#ffc451',
                enter: 0.59,
                fan: {
                    x: 415,
                    y: 87,
                },
                expanded: {
                    x: 413,
                    y: 76,
                },
            },
            {
                label: 'Muse Code',
                color: '#ad8dfd',
                enter: 0.7,
                fan: {
                    x: 273,
                    y: 244,
                },
                expanded: {
                    x: 210,
                    y: 209,
                },
            },
            {
                label: 'Grok Build',
                color: '#b6c4de',
                enter: 1.91,
                expanded: {
                    x: -322,
                    y: -156,
                },
            },
            {
                label: 'Hermes',
                color: '#ff659d',
                enter: 1.98,
                expanded: {
                    x: -61,
                    y: -232,
                },
            },
            {
                label: 'Nanobot',
                color: '#bade61',
                enter: 2.05,
                expanded: {
                    x: -61,
                    y: 231,
                },
            },
            {
                label: 'GitHub Copilot',
                color: '#51c2f6',
                enter: 2.12,
                expanded: {
                    x: -322,
                    y: 157,
                },
            },
        ],
        handoffs: [
            {
                at: 2.31,
                leader: 6,
            },
            {
                at: 2.72,
                leader: 2,
            },
            {
                at: 3.12,
                leader: 7,
            },
            {
                at: 3.53,
                leader: 0,
            },
        ],
    })
