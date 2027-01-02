import { createSwarmExtension } from '@lixpi/canvas-components/effects/swarm'
import { documentTheme } from '@lixpi/themes/browser'
import {
    claudeIcon,
    codexIcon,
    deepSeekIcon,
    geminiColorIcon,
    lixpiLogo,
    zaiIcon,
} from '@lixpi/ui-kit/svg'

// Poses follow the fan from top to bottom after Lixpi: Codex, Claude, DeepSeek, GLM and Gemini.
// Claude and Gemini remain followers. The longer sweeps bend away from them.
export const createSignInSwarm = () =>
    createSwarmExtension({
        previewMotion: import.meta.env.DEV,
        agents: [
            {
                icon: lixpiLogo,
                color: '#ff9856',
                get ink() {
                    return documentTheme(document).components.authPanel.brand.base.foreground
                },
                enter: 0,
                fan: {
                    x: -337,
                    y: 0,
                },
                expanded: {
                    x: -372,
                    y: 0,
                },
            },
            {
                icon: codexIcon,
                color: '#5a9aff',
                enter: 0.37,
                fan: {
                    x: 259,
                    y: -260,
                },
                expanded: {
                    x: -110,
                    y: -245,
                },
            },
            {
                icon: claudeIcon,
                color: '#f28e62',
                ink: '#d97757',
                enter: 0.48,
                fan: {
                    x: 386,
                    y: -135,
                },
                expanded: {
                    x: 260,
                    y: -181,
                },
            },
            {
                icon: deepSeekIcon,
                color: '#6289ff',
                ink: '#4d6bfe',
                enter: 0.59,
                fan: {
                    x: 432,
                    y: 0,
                },
                expanded: {
                    x: 420,
                    y: 0,
                },
            },
            {
                icon: zaiIcon,
                color: '#ad8dfd',
                enter: 0.7,
                fan: {
                    x: 386,
                    y: 135,
                },
                expanded: {
                    x: 260,
                    y: 181,
                },
            },
            {
                icon: geminiColorIcon,
                color: '#77a9a2',
                ink: 'transparent',
                iconOpacity: 0.82,
                enter: 0.81,
                fan: {
                    x: 259,
                    y: 260,
                },
                expanded: {
                    x: 50,
                    y: 245,
                },
            },
        ],
        // Lixpi's children fan down. OpenAI's children fan left, clear of
        // the ring's path to DeepSeek and the permanent agents on the right.
        // Stagger siblings by a few frames. Their entry and reply orders
        // are independent of the order in which their icons are drawn.
        children: [
            {
                parent: 0,
                agent: 0,
                enter: 1.416,
                returnAt: 7.704,
                offset: {
                    x: -54,
                    y: 216,
                },
                followerOffset: {
                    x: -50,
                    y: 184,
                },
            },
            {
                parent: 0,
                agent: 0,
                enter: 1.36,
                returnAt: 7.765,
                offset: {
                    x: 54,
                    y: 216,
                },
                followerOffset: {
                    x: 50,
                    y: 184,
                },
                children: [
                    {
                        agent: 3,
                        enter: 1.565,
                        returnAt: 6.19,
                        offset: {
                            x: 158,
                            y: -41,
                        },
                    },
                    {
                        agent: 4,
                        enter: 1.636,
                        returnAt: 6.14,
                        offset: {
                            x: 158,
                            y: 41,
                        },
                    },
                ],
            },
            {
                parent: 1,
                agent: 2,
                enter: 3.972,
                returnAt: 10.315,
                offset: {
                    x: -216,
                    y: -94,
                },
                followerOffset: {
                    x: -186,
                    y: -88,
                },
            },
            {
                parent: 1,
                agent: 1,
                enter: 3.88,
                returnAt: 10.397,
                offset: {
                    x: -216,
                    y: 0,
                },
                followerOffset: {
                    x: -186,
                    y: 0,
                },
                children: [
                    {
                        agent: 2,
                        enter: 4.124,
                        returnAt: 8.561,
                        offset: {
                            x: -154,
                            y: -41,
                        },
                    },
                    {
                        agent: 5,
                        enter: 4.077,
                        returnAt: 8.597,
                        offset: {
                            x: -154,
                            y: 41,
                        },
                    },
                ],
            },
            {
                parent: 1,
                agent: 1,
                enter: 3.917,
                returnAt: 10.364,
                offset: {
                    x: -216,
                    y: 94,
                },
                followerOffset: {
                    x: -186,
                    y: 88,
                },
            },
        ],
        handoffs: [
            {
                at: 3.3,
                leader: 1,
                positions: [
                    {
                        x: -368,
                        y: 95,
                    },
                    {
                        x: -82,
                        y: -211,
                    },
                    {
                        x: 270,
                        y: -210,
                    },
                    {
                        x: 410,
                        y: -32,
                    },
                    {
                        x: 315,
                        y: 175,
                    },
                    {
                        x: 22,
                        y: 245,
                    },
                ],
            },
            {
                at: 6.9,
                leader: 3,
                reverseArc: true,
                positions: [
                    {
                        x: -418,
                        y: 0,
                    },
                    {
                        x: -147,
                        y: -188,
                    },
                    {
                        x: 105,
                        y: -240,
                    },
                    {
                        x: 374,
                        y: 0,
                    },
                    {
                        x: 105,
                        y: 240,
                    },
                    {
                        x: -253,
                        y: 170,
                    },
                ],
            },
            {
                at: 9.2,
                leader: 4,
                positions: [
                    {
                        x: -411,
                        y: 0,
                    },
                    {
                        x: -216,
                        y: -200,
                    },
                    {
                        x: 94,
                        y: -248,
                    },
                    {
                        x: 417,
                        y: -133,
                    },
                    {
                        x: 330,
                        y: 180,
                    },
                    {
                        x: -180,
                        y: 240,
                    },
                ],
            },
            {
                at: 11.5,
                leader: 0,
                reverseArc: true,
            },
        ],
    })
