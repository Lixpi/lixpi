import assert from 'node:assert/strict'
import { test } from 'node:test'
import { approvalUrl } from './claude-approval-url.ts'

test('accept only Claude approval links with the browser-accessible vendor return', () => {
    const native = new URL('https://claude.com/cai/oauth/authorize')
    native.searchParams.set(
        'state',
        'synthetic-state',
    )
    native.searchParams.set(
        'code_challenge',
        'synthetic-challenge',
    )
    native.searchParams.set(
        'redirect_uri',
        'https://platform.claude.com/oauth/code/callback',
    )
    assert.equal(
        approvalUrl(native.href),
        native.href,
    )
    const alternateOrigin = new URL(native)
    alternateOrigin.hostname = 'example.test'
    assert.equal(
        approvalUrl(alternateOrigin.href),
        undefined,
    )
    native.searchParams.append(
        'redirect_uri',
        'http://localhost:3000/callback',
    )
    assert.equal(
        approvalUrl(native.href),
        undefined,
    )
    native.searchParams.set(
        'redirect_uri',
        'http://localhost:3000/callback',
    )
    assert.equal(
        approvalUrl(native.href),
        undefined,
    )
})
