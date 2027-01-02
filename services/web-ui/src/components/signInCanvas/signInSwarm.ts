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
        // Illustrative results from a single search experiment. No user
        // research or model calls are needed on the sign-in page.
        brief: {
            question: 'Can we surface more relevant papers in the first 10 results?',
            task: 'Review retrieval methods, train a reranker and test it against hybrid search.',
            constraint: 'Keep 95% of searches under 60 ms.',
        },
        // Overlap the three reveals so all the notes are visible together
        // before the wires retract.
        results: [
            {
                kind: 'papers',
                title: 'Literature review',
                summary: '24 papers selected from 86 reviewed',
                hypothesis: 'Reranking abstracts can lift relevant papers from ranks 11–50 into the first ten results.',
                topics: [
                    {
                        name: 'Hybrid search',
                        method: 'Combine keyword and vector matches.',
                        count: 11,
                    },
                    {
                        name: 'Reranking',
                        method: 'Score each match with a cross-encoder.',
                        count: 8,
                    },
                    {
                        name: 'Query expansion',
                        method: 'Add related terms before retrieval.',
                        count: 5,
                    },
                ],
                color: '#84adff',
                duration: 0.08,
            },
            {
                kind: 'evaluation',
                title: 'Model evaluation',
                summary: '8 epochs · 1,000 held-out queries',
                method: 'Score the top 10, 25, 50 or 100 papers per query. Use the same test queries for all four runs.',
                metric: 'Recall@10',
                ranking: [0.64, 0.76],
                latency: [42, 56],
                baseline: 82,
                epochs: [82, 84, 83.5, 86, 88, 87.5, 90, 91],
                color: '#54d7be',
                duration: 0.095,
            },
            {
                kind: 'report',
                title: 'Final report',
                summary: '8 pages  ·  24 citations',
                recommendation: 'Rerank the top 50 hybrid search results.',
                finding: 'Recall@10 rose from 82% to 91%. The reranker kept 95% of queries under 56 ms, within the 60 ms limit.',
                tradeoff: 'Scoring 100 candidates added only 0.5 percentage points of recall and pushed P95 latency to 70 ms.',
                budget: 60,
                trials: [
                    {
                        label: 'Baseline',
                        latency: 42,
                        recall: 82,
                    },
                    {
                        label: 'Top 10',
                        latency: 45,
                        recall: 85,
                    },
                    {
                        label: 'Top 25',
                        latency: 49,
                        recall: 88,
                    },
                    {
                        label: 'Top 50',
                        latency: 56,
                        recall: 91,
                    },
                    {
                        label: 'Top 100',
                        latency: 70,
                        recall: 91.5,
                    },
                ],
                files: ['references.bib', 'query-scores.csv', 'retrieval.canvas'],
                color: '#ffa875',
                duration: 0.11,
            },
        ],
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
        // Keep both Lixpi tiers below their parents. The first tier draws
        // closer when Lixpi moves down so the grandchildren stay in view.
        // OpenAI's children fan left, clear of
        // the ring's path to DeepSeek and the permanent agents on the right.
        // Stagger siblings by a few frames. Their entry and reply orders
        // are independent of the order in which their icons are drawn.
        children: [
            {
                parent: 0,
                agent: 0,
                enter: 1.416,
                returnAt: 5.39,
                offset: {
                    x: -54,
                    y: 188,
                },
                followerOffset: {
                    x: -50,
                    y: 120,
                },
            },
            {
                parent: 0,
                agent: 0,
                enter: 1.36,
                returnAt: 5.45,
                offset: {
                    x: 54,
                    y: 188,
                },
                followerOffset: {
                    x: 50,
                    y: 120,
                },
                children: [
                    {
                        agent: 3,
                        enter: 1.565,
                        returnAt: 4.765,
                        offset: {
                            x: -48,
                            y: 118,
                        },
                    },
                    {
                        agent: 4,
                        enter: 1.636,
                        returnAt: 4.715,
                        offset: {
                            x: 48,
                            y: 118,
                        },
                    },
                ],
            },
            {
                parent: 1,
                agent: 2,
                enter: 3.972,
                returnAt: 6.42,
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
                returnAt: 6.502,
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
                        returnAt: 5.68,
                        offset: {
                            x: -154,
                            y: -41,
                        },
                    },
                    {
                        agent: 5,
                        enter: 4.077,
                        returnAt: 5.715,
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
                returnAt: 6.469,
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
        // Give OpenAI time to launch both levels, then carry the remaining
        // replies across the shorter DeepSeek and GLM turns.
        handoffs: [
            {
                at: 3.3,
                leader: 1,
                // Gemini sits almost directly below OpenAI in this pose.
                verticalTargets: [5],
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
                at: 5,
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
                at: 5.9,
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
                at: 6.8,
                leader: 0,
                reverseArc: true,
            },
        ],
    })
