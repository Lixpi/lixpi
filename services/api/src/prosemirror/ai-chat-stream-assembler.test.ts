import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    STREAM_STATUS,
    type CapabilityGenerationTrace,
    type MediaGenerationRunMeta,
} from '@lixpi/constants'

import {
    AiChatProseMirrorStreamAssembler,
    settlePersistedGenerationNode,
} from './ai-chat-stream-assembler.ts'

type JsonNode = {
    type?: string
    attrs?: Record<string, any>
    text?: string
    content?: JsonNode[]
}

const findNode = (root: JsonNode, predicate: (node: JsonNode) => boolean): JsonNode | undefined => {
    if (predicate(root))
        return root

    for (const child of root.content ?? []) {
        const found = findNode(child, predicate)

        if (found)
            return found
    }

    return undefined
}

const createTransport = () => {
    let subjectSeq = 0
    let streamSequence = 0

    return {
        getCurrentSubjectState: vi.fn(async () => ({
            subjectSeq,
            streamSequence,
        })),
        replayDocumentStepEvents: vi.fn(async () => []),
        purgeDocumentSubject: vi.fn(async () => {
            subjectSeq = 0
            streamSequence = 0
        }),
        publishAiStreamStep: vi.fn(async (event: { subjectSeq: number }) => {
            subjectSeq = event.subjectSeq
            streamSequence += 1

            return {
                envelope: { subjectSeq },
                streamSequence,
            }
        }),
        publishControlEvent: vi.fn(async (event: { subjectSeq: number }) => {
            subjectSeq = event.subjectSeq
            streamSequence += 1

            return {
                envelope: { subjectSeq },
                streamSequence,
            }
        }),
        isExpectationFailure: vi.fn(() => false),
    }
}

describe('AiChatProseMirrorStreamAssembler Capability generation history', () => {
    it('persists the capability trace and the reasoning model response in the same reasoning section', async () => {
        const generationRun: MediaGenerationRunMeta = {
            requestKind: 'media-generation-matrix',
            generationRequestId: 'request-1',
            reasoningRunId: 'reasoning-1',
            reasoningModelId: 'Google:gemini-2.5-flash',
            reasoningIndex: 0,
        }
        const trace: CapabilityGenerationTrace = {
            traceVersion: 'capability-generation-trace-v1',
            generationRun,
            capabilityId: 'fixture-artifact',
            capabilityName: 'Fixture Artifact',
            capabilityRunId: 'timeline-run',
            chatModelProvider: 'Google',
            chatModelId: 'Google:gemini-2.5-flash',
            input: {
                durationMs: 15000,
                precisionMs: 2000,
            },
            outputAssetIds: ['timeline-asset'],
            steps: [{
                stepId: 'persist',
                title: 'Persist timeline',
                status: 'completed',
            }],
        }
        const assembler = new AiChatProseMirrorStreamAssembler({
            organizationId: 'organization-1',
            workspaceId: 'workspace-1',
            aiChatThreadId: 'thread-1',
            leaseId: 'lease-1',
            leaseHolderId: 'holder-1',
            provider: 'Google',
            generationRun,
            transport: createTransport() as any,
        })

        assembler.handleContent({
            status: STREAM_STATUS.START_STREAM,
            aiProvider: 'Google',
            generationRun,
        })
        assembler.handleContent({
            status: STREAM_STATUS.CAPABILITY_GENERATION_TRACE,
            aiProvider: 'Google',
            generationRun,
            capabilityGenerationTrace: trace,
        })
        assembler.handleContent({
            status: STREAM_STATUS.STREAMING,
            aiProvider: 'Google',
            generationRun,
            text: 'The fixture artifact is ready.',
        })
        await assembler.finishTextPhase()
        await assembler.flushPendingWork()

        const snapshot = assembler.snapshotForProjection() as JsonNode
        const reasoningSection = findNode(snapshot, node => (
            node.type === 'aiReasoningSection' && node.attrs?.reasoningRunId === 'reasoning-1'
        ))
        const traceBlock = findNode(reasoningSection!, node => node.type === 'aiCollapsibleBlock')

        expect(reasoningSection).toBeDefined()
        expect(traceBlock?.attrs).toMatchObject({
            title: 'Fixture Artifact generation details',
            isStreaming: false,
            capabilityGenerationTrace: expect.objectContaining({
                capabilityRunId: 'timeline-run',
                outputAssetIds: ['timeline-asset'],
            }),
        })
        expect(JSON.stringify(reasoningSection)).toContain('The fixture artifact is ready.')
    })

    it('removes unfinished request media while preserving completed media on cancellation', () => {
        const persistedDocument: JsonNode = {
            type: 'doc',
            content: [{
                type: 'aiResponseMessage',
                attrs: {
                    generationRequestId: 'request-1',
                    isInitialRenderAnimation: true,
                    isReceivingAnimation: true,
                },
                content: [
                    {
                        type: 'aiGeneratedImage',
                        attrs: {
                            generationRequestId: 'request-1',
                            isPartial: true,
                            imageData: 'data:image/png;base64,unfinished',
                        },
                    },
                    {
                        type: 'aiGeneratedImage',
                        attrs: {
                            generationRequestId: 'request-1',
                            isPartial: false,
                            imageData: '/api/assets/completed/renditions/canonical',
                        },
                    },
                    {
                        type: 'aiGeneratedVideo',
                        attrs: {
                            generationRequestId: 'request-1',
                            isPending: true,
                        },
                    },
                ],
            }],
        }

        const settled = settlePersistedGenerationNode(persistedDocument, 'request-1')

        expect(settled.changed).toBe(true)
        expect(findNode(settled.node!, node => (
            node.type === 'aiGeneratedImage' && node.attrs?.isPartial === true
        ))).toBeUndefined()
        expect(findNode(settled.node!, node => (
            node.type === 'aiGeneratedImage' && node.attrs?.isPartial === false
        ))).toBeDefined()
        expect(findNode(settled.node!, node => node.type === 'aiGeneratedVideo')).toBeUndefined()
        expect(findNode(settled.node!, node => node.type === 'aiResponseMessage')?.attrs).toMatchObject({
            isInitialRenderAnimation: false,
            isReceivingAnimation: false,
        })
    })

    it('removes a live partial image when its generation request is cancelled', async () => {
        const generationRun: MediaGenerationRunMeta = {
            requestKind: 'media-generation-matrix',
            generationRequestId: 'request-1',
            reasoningRunId: 'reasoning-1',
            reasoningModelId: 'Google:gemini-2.5-flash',
            reasoningIndex: 0,
            mediaRunId: 'reasoning-1:image:0',
            mediaModelId: 'OpenAI:gpt-image-2',
            mediaType: 'image',
            mediaIndex: 0,
        }
        const assembler = new AiChatProseMirrorStreamAssembler({
            organizationId: 'organization-1',
            workspaceId: 'workspace-1',
            aiChatThreadId: 'thread-1',
            leaseId: 'lease-1',
            leaseHolderId: 'holder-1',
            provider: 'Google',
            generationRun,
            transport: createTransport() as any,
        })
        ;(assembler as any).persistFinalSnapshot = vi.fn(async () => undefined)
        assembler.handleContent({
            status: STREAM_STATUS.START_STREAM,
            aiProvider: 'Google',
            generationRun,
        })
        assembler.handleContent({
            status: STREAM_STATUS.IMAGE_PARTIAL,
            aiProvider: 'Google',
            generationRun,
            imageUrl: '/api/transient-media/workspaces/workspace-1/objects/partial.png',
            assetId: 'asset-1',
            partialIndex: 1,
        })
        await assembler.flushPendingWork()
        expect(findNode(
            assembler.snapshotForProjection() as JsonNode,
            node => node.type === 'aiGeneratedImage' && node.attrs?.isPartial === true,
        )).toBeDefined()

        await assembler.cancelGenerationRequest('request-1')

        expect(findNode(
            assembler.snapshotForProjection() as JsonNode,
            node => node.type === 'aiGeneratedImage',
        )).toBeUndefined()
    })
})


describe('AiChatProseMirrorStreamAssembler chart blocks', () => {
    it('assembles chart data split across streaming tokens and preserves surrounding content', async () => {
        const assembler = new AiChatProseMirrorStreamAssembler({
            organizationId: 'organization-1',
            workspaceId: 'workspace-1',
            aiChatThreadId: 'thread-1',
            leaseId: 'lease-1',
            leaseHolderId: 'holder-1',
            provider: 'Google',
            projectionOnly: true,
        })
        const spec = {
            kind: 'bar',
            title: 'Run totals',
            columns: ['Run', 'Cost'],
            rows: [['First', 23], ['Second', 47]],
        }
        const text = `Before\n\n\`\`\`chart\n${  JSON.stringify(spec, null, 2)  }\n\`\`\`\n\nAfter\n\n\`\`\`chart\n{}\n\`\`\``

        for (const character of text)
            assembler.parseToken(character)

        await assembler.end()

        const snapshot = assembler.snapshotForProjection() as JsonNode
        const response = findNode(snapshot, node => node.type === 'aiResponseMessage')
        const chart = findNode(snapshot, node => node.type === 'chart')
        const invalid = findNode(snapshot, node => node.type === 'code_block')

        expect(chart?.attrs?.spec).toEqual(spec)
        expect(invalid?.content?.[0]?.text?.trim()).toBe('{}')
        expect(response?.content?.map(node => node.type)).toEqual(['paragraph', 'chart', 'paragraph', 'code_block'])
        expect(JSON.stringify(response)).toContain('Before')
        expect(JSON.stringify(response)).toContain('After')
    })
})
