import { type AddressInfo } from 'node:net'
import express from 'express'
import { describe, expect, it, vi } from 'vitest'
import { createBrowserCodexRoutes } from './browser-codex-routes.ts'

vi.mock('../helpers/auth.ts', () => ({ jwtVerifier: { verify: vi.fn() } }))

describe('Codex Settings routing', () => {
    it('requires the Settings origin and authenticated account on every operation', async () => {
        const settingsOrigin = 'https://portal.example.test'
        const actor = {
            scope: 'account-scope',
            customerId: 'customer-1',
            expiresAt: Date.now() + 60000,
        }
        const login = {
            requestId: 'request-1',
            verificationUrl: 'https://auth.openai.com/codex/device',
            userCode: 'ABCD-1234',
            expiresAt: actor.expiresAt,
        }
        const account = {
            start: vi.fn().mockResolvedValue(login),
            status: vi.fn().mockResolvedValue({ state: 'signed-in' }),
            account: vi.fn().mockResolvedValue({
                state: 'signed-in',
                planType: 'plus',
            }),
            cancel: vi.fn().mockResolvedValue(undefined),
        }
        const app = express()
        app.use('/api/browser-codex', createBrowserCodexRoutes({
            settingsOrigin,
            stage: 'test',
            account,
            authenticate: async request => request.get('Authorization') === 'Bearer test' ? actor : undefined,
        }))
        const server = app.listen(0, '127.0.0.1')

        try {
            await new Promise<void>(resolve => server.once('listening', resolve))
            const origin = `http://127.0.0.1:${  (server.address() as AddressInfo).port  }/api/browser-codex`
            const headers = {
                Origin: settingsOrigin,
                Authorization: 'Bearer test',
            }
            expect((await fetch(`${origin  }/sessions`, {
                method: 'POST',
                headers: { Origin: settingsOrigin },
            })).status).toBe(401)
            expect((await fetch(`${origin  }/sessions`, {
                method: 'POST',
                headers: {
                    ...headers,
                    Origin: 'https://other.test',
                },
            })).status).toBe(403)
            expect(account.start).not.toHaveBeenCalled()
            const started = await fetch(`${origin  }/sessions`, {
                method: 'POST',
                headers,
            })
            expect(started.status).toBe(201)
            expect(started.headers.get('cache-control')).toBe('no-store')
            expect(await started.json()).toEqual(login)
            const authenticated = {
                customerId: actor.customerId,
                profileScope: actor.scope,
            }
            expect(account.start).toHaveBeenCalledWith(authenticated)
            expect(await (await fetch(`${origin  }/sessions/request-1`, { headers })).json()).toEqual({ state: 'signed-in' })
            expect(account.status).toHaveBeenCalledWith(authenticated, 'request-1')
            expect(await (await fetch(`${origin  }/account`, { headers })).json()).toEqual({
                state: 'signed-in',
                planType: 'plus',
            })
            expect((await fetch(`${origin  }/sessions/request-1`, {
                method: 'DELETE',
                headers,
            })).status).toBe(204)
            expect(account.cancel).toHaveBeenCalledWith(authenticated, 'request-1')

            const storageFull = {
                code: 'storage-full',
                message: 'Private runner storage details',
            }
            account.start.mockRejectedValueOnce(storageFull)
            account.status.mockRejectedValueOnce(storageFull)
            const failedStart = await fetch(`${origin}/sessions`, {
                method: 'POST',
                headers,
            })
            const failedPoll = await fetch(`${origin}/sessions/request-1`, { headers })

            for (const response of [failedStart, failedPoll]) {
                expect(response.status).toBe(507)
                expect(response.headers.get('access-control-allow-origin')).toBe(settingsOrigin)
                expect(await response.text()).toBe('')
            }
        } finally {
            await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
        }
    })
})
