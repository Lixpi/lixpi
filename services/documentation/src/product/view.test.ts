// @vitest-environment happy-dom
import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import { renderProductDocument } from './document.ts'
import { mountProductDocument } from './view.ts'

describe('Read-only Product document', () => {
    it('renders text, formatting, tables and links through the real ProseMirror view and rejects content mutations', () => {
        const host = document.createElement('article')
        document.body.append(host)
        const compiled = renderProductDocument('# Architecture\n\n**Shared** work and [context](#architecture).\n\n| Layer | Owns |\n| --- | --- |\n| API | Authorization |')
        const editor = mountProductDocument(host, compiled.document, {})

        try {
            expect(editor.view.editable).toBe(false)
            expect(editor.view.dom.getAttribute('contenteditable')).toBe('false')
            expect(host.querySelector('h1')?.id).toBe('architecture')
            expect(host.querySelector('strong')?.textContent).toBe('Shared')
            expect(host.querySelector('table td')?.textContent).toBe('API')
            expect(host.querySelector('a')?.getAttribute('href')).toBe('#architecture')
            const before = editor.view.state.doc
            editor.view.dispatch(editor.view.state.tr.insertText('Forbidden', 1))
            expect(editor.view.state.doc.eq(before)).toBe(true)
        } finally {
            editor.destroy()
            host.remove()
        }
    })

    it('renders fenced and indented blocks in read-only CodeMirror and leaves inline code in the paragraph', () => {
        const host = document.createElement('article')
        document.body.append(host)
        const compiled = renderProductDocument('Use `state.tr`.\n\n```typescript\nconst change = state.tr\n    .insertText("Hello")\n```\n\n    change.steps')
        const editor = mountProductDocument(host, compiled.document, {})

        try {
            expect(host.querySelector('p code')?.textContent).toBe('state.tr')
            const blocks = host.querySelectorAll('.cm-editor .cm-content')
            expect(blocks).toHaveLength(2)

            for (const block of blocks)
                expect(block.getAttribute('contenteditable')).toBe('false')

            expect(Array.from(blocks[0].querySelectorAll('.cm-line'), line => line.textContent)).toEqual([
                'const change = state.tr',
                '    .insertText("Hello")',
            ])
            expect(blocks[1].textContent).toBe('change.steps')

            editor.replaceDocument(renderProductDocument('Only `inline` code.').document)
            expect(host.querySelector('.cm-editor')).toBeNull()
            expect(host.querySelector('p code')?.textContent).toBe('inline')
        } finally {
            editor.destroy()
            host.remove()
        }
    })

    it('keeps interactive embed DOM outside document mutation and destroys it on replacement and teardown', () => {
        const host = document.createElement('article')
        document.body.append(host)
        const dispose = vi.fn()
        const clicked = vi.fn()
        const renderer = vi.fn((container: HTMLElement) => {
            const button = document.createElement('button')
            button.textContent = 'Interact'
            button.addEventListener('click', clicked)
            container.append(button)

            return { destroy: dispose }
        })
        const source = {
            type: 'doc',
            content: [{
                type: 'embedded_content',
                attrs: {
                    kind: 'interactive-example',
                    data: { version: 1 },
                },
            }],
        }
        const editor = mountProductDocument(host, source, { 'interactive-example': renderer })

        try {
            host.querySelector('button')!.click()
            expect(clicked).toHaveBeenCalledOnce()
            expect(editor.view.state.doc.firstChild?.type.name).toBe('embedded_content')
            editor.replaceDocument(renderProductDocument('Replacement text').document)
            expect(dispose).toHaveBeenCalledOnce()
            editor.replaceDocument(source)
            expect(renderer).toHaveBeenCalledTimes(2)
        } finally {
            editor.destroy()
            host.remove()
        }

        expect(dispose).toHaveBeenCalledTimes(2)
    })
})
