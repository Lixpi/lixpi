import {
    describe,
    expect,
    it,
} from 'vitest'
import { parseResponseMetadata } from './response-metadata.ts'

describe('parseResponseMetadata', () => {
    it('keeps only the shared execution contract when reading serialized attributes', () => {
        expect(parseResponseMetadata(JSON.stringify({
            harness: 'codex',
            modelShortTitle: ' Sol ',
            reasoningEffort: 'high',
            secret: 'not a display field',
            provider: 42,
        }))).toEqual({
            harness: 'codex',
            modelShortTitle: 'Sol',
            reasoningEffort: 'high',
        })
    })

    it.each([null, undefined, '', '{', 'null', [], {}, { harness: 'invalid' }])(
        'rejects malformed metadata without inventing a harness',
        value => expect(parseResponseMetadata(value)).toBeNull(),
    )
})
