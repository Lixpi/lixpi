// @vitest-environment happy-dom
import {
    expect,
    it,
    vi,
} from 'vitest'
import { compositionFrameDocument } from './composition-frame.ts'
import {
    CompositionFrameSession,
    type CompositionFramePort,
} from './composition-frame-session.ts'
import { COMPOSITION_FRAME_PROTOCOL } from './composition-frame-protocol.ts'

it('keeps custom code in nested opaque frames with no network capability', () => {
    const markup = compositionFrameDocument('const value = "</script>"', 'nonce-fixture')
    expect(markup).toContain('sandbox="allow-scripts"')
    expect(markup).not.toContain('allow-same-origin')
    expect(markup).toContain("connect-src 'none'")
    expect(markup).toContain("form-action 'none'")
    expect(markup).toContain('\\u003c/script>')
})

it('intersects guest capabilities with host grants, denies operations and rejects replay', () => {
    const port: CompositionFramePort = {
        postMessage: vi.fn(),
        close: vi.fn(),
        onmessage: null,
        onmessageerror: null,
    }
    const onOperation = vi.fn()
    const onClose = vi.fn()
    const session = new CompositionFrameSession(port, {
        protocol: COMPOSITION_FRAME_PROTOCOL,
        type: 'hello',
        versions: [1],
        capabilities: ['state', 'operation:train'],
    }, {
        scope: {
            principalId: 'fixture',
            viewId: 'first',
            pin: {
                entryId: 'test/application',
                revision: 1,
            },
        },
        grants: ['state'],
        inputs: {},
        fixture: true,
        onOperation,
        onClose,
    })

    try {
        expect(session.welcome.capabilities).toEqual(['state'])
        const send = (sequence: number, message: object) => port.onmessage?.(new MessageEvent('message', { data: {
            ...message,
            sequence,
            session: session.welcome.session,
        } }))
        send(1, { type: 'ready' })
        send(2, {
            type: 'operation',
            requestId: 'attempt',
            operation: 'train',
            input: {},
        })
        expect(onOperation).not.toHaveBeenCalled()
        expect(port.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'result',
            requestId: 'attempt',
            ok: false,
        }))
        send(2, { type: 'ready' })
        expect(onClose).toHaveBeenCalled()
    } finally {
        session.close('Fixture complete')
    }
})
