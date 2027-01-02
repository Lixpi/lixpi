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
                    x: -110,
                    y: 245,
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
                        y: 127,
                    },
                    {
                        x: -182,
                        y: -226,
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
                at: 5.6,
                leader: 3,
                reverseArc: true,
                positions: [
                    {
                        x: -418,
                        y: 0,
                    },
                    {
                        x: -253,
                        y: -170,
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
                at: 7.9,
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
                at: 10.2,
                leader: 0,
                reverseArc: true,
            },
        ],
    })
