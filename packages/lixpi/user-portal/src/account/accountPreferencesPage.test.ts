import {
    CodexStorageFullError,
    createUserStore,
} from '@lixpi/auth-client'
import {
    LoadingStatus,
    NATS_SUBJECTS,
} from '@lixpi/constants'
import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import { createAccountPreferencesPage } from './accountPreferencesPage.ts'
import {
    type UserPortalModuleContext,
} from '../types.ts'

type OpenBrowserAgent = NonNullable<UserPortalModuleContext['browserAgent']>['open']

const renderPreferences = (
    request: ReturnType<typeof vi.fn>,
    browserAgent?: UserPortalModuleContext['browserAgent'],
    codexAccount?: UserPortalModuleContext['codexAccount'],
) => {
    const userStore = createUserStore()
    userStore.setDataValues({ userId: 'user-1' })
    userStore.setMetaValues({ loadingStatus: LoadingStatus.success })
    const page = createAccountPreferencesPage({
        userStore,
        getToken: async () => 'access-token',
        browserAgent,
        codexAccount,
        nats: {
            request: async (subject: string, requestPayload: Record<string, unknown>) =>
                subject === NATS_SUBJECTS.USER_SUBJECTS.GET_USER
                    ? {
                        userId: 'user-1',
                        preferences: { orchestration: {
                            revision: 3,
                            defaults: {},
                            overrides: [],
                            launchGrants: [],
                        } },
                        agentOrchestrationOptions: {
                            enrollmentAvailable: true,
                            profiles: [{
                                runnerId: 'test-runner',
                                profileId: 'test-helper',
                                location: 'customer',
                            }],
                            tiers: [{
                                id: 'terra',
                                label: 'Terra',
                            }],
                        },
                    }
                    : await request(subject, requestPayload),
        } as unknown as UserPortalModuleContext['nats'],
    })
    const [appearance, contextMode, midRunPolicy] = page.el.querySelectorAll('select')
    const [appearanceForm, agentForm] = page.el.querySelectorAll('form')

    return {
        page,
        userStore,
        appearance,
        contextMode,
        midRunPolicy,
        appearanceForm,
        agentForm,
    }
}

describe('account preferences page', () => {
    it('shows the Codex mark and restores Connect after sign-out or an account switch', async () => {
        const connection = {
            available: true,
            account: vi.fn()
                .mockResolvedValueOnce({
                    connected: true,
                    planType: 'plus',
                })
                .mockResolvedValueOnce({ connected: false })
                .mockResolvedValueOnce({
                    connected: true,
                    planType: 'plus',
                })
                .mockRejectedValueOnce(new Error('unavailable')),
            start: vi.fn(),
            status: vi.fn(),
            cancel: vi.fn(),
        }
        const {
            page,
            userStore,
        } = renderPreferences(vi.fn(), undefined, connection)

        try {
            const connect = [...page.el.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Connect Codex')!
            const section = connect.closest('section')!
            const icon = section.querySelector('.user-portal-provider-icon svg')
            const status = section.querySelector('[role="status"]')!
            expect(icon?.getAttribute('viewBox')).toBe('0 0 20 20')
            await vi.waitFor(() => expect(connect.hidden).toBe(true))
            expect(status.textContent).toBe('Connected to ChatGPT (plus).')
            connect.click()
            expect(connection.start).not.toHaveBeenCalled()

            window.dispatchEvent(new Event('focus'))
            await vi.waitFor(() => expect(connect.hidden).toBe(false))
            expect(section.querySelector('.user-portal-provider-icon svg')).toBe(icon)

            window.dispatchEvent(new Event('focus'))
            await vi.waitFor(() => expect(connect.hidden).toBe(true))
            userStore.setDataValues({ userId: 'user-2' })
            await vi.waitFor(() => expect(status.textContent).toBe('Could not check the saved Codex connection.'))
            expect(connect.hidden).toBe(false)
        } finally {
            page.destroy()
        }
    })

    it('hides Connect Codex when the device request reports sign-in', async () => {
        const connection = {
            available: true,
            account: vi.fn().mockResolvedValue({ connected: false }),
            start: vi.fn().mockResolvedValue({
                requestId: 'device-request',
                userCode: 'ABCD-1234',
                expiresAt: Date.now() + 60000,
                verificationUrl: 'https://auth.openai.com/codex/device',
            }),
            status: vi.fn().mockResolvedValue('signed-in'),
            cancel: vi.fn(),
        }
        const { page } = renderPreferences(vi.fn(), undefined, connection)

        try {
            const connect = [...page.el.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Connect Codex')!
            const section = connect.closest('section')!
            connect.click()
            await vi.waitFor(() => expect(connect.hidden).toBe(true))
            expect(section.querySelector('[role="status"]')?.textContent).toBe('Codex is connected to your ChatGPT account.')
            expect(section.querySelector('code')?.textContent).toBe('')
            expect(section.querySelector('.user-portal-provider-icon svg')).toBeTruthy()
        } finally {
            page.destroy()
        }
    })

    it('connects Codex with a device code and clears that code when the account changes', async () => {
        const connection = {
            available: true,
            account: vi.fn().mockResolvedValue({ connected: false }),
            start: vi.fn().mockResolvedValue({
                requestId: 'device-request',
                userCode: 'ABCD-1234',
                expiresAt: Date.now() + 60000,
                verificationUrl: 'https://auth.openai.com/codex/device',
            }),
            status: vi.fn().mockResolvedValue('pending'),
            cancel: vi.fn(),
        }
        const {
            page,
            userStore,
        } = renderPreferences(vi.fn(), undefined, connection)

        try {
            const button = [...page.el.querySelectorAll('button')].find(item => item.textContent?.trim() === 'Connect Codex')!
            const section = button.closest('section')!
            expect(section.hidden).toBe(false)
            expect(connection.start).not.toHaveBeenCalled()
            button.click()
            await vi.waitFor(() => expect(section.querySelector('code')?.textContent).toBe('ABCD-1234'))
            expect(section.querySelector('a')?.getAttribute('href')).toBe('https://auth.openai.com/codex/device')
            userStore.setDataValues({ userId: 'user-2' })
            await vi.waitFor(() => expect(section.querySelector('code')?.textContent).toBe(''))
            expect(section.querySelector('a')?.hasAttribute('href')).toBe(false)
        } finally {
            page.destroy()
        }
    })

    it('keeps polling the same Codex challenge after an outage and reconciles its disappearance', async () => {
        vi.useFakeTimers()
        const connection = {
            available: true,
            account: vi.fn()
                .mockResolvedValueOnce({ connected: false })
                .mockResolvedValueOnce({ connected: true }),
            start: vi.fn().mockResolvedValue({
                requestId: 'device-request',
                userCode: 'ABCD-1234',
                expiresAt: Date.now() + 60000,
                verificationUrl: 'https://auth.openai.com/codex/device',
            }),
            status: vi.fn().mockResolvedValueOnce('unavailable').mockResolvedValueOnce('missing'),
            cancel: vi.fn(),
        }
        const { page } = renderPreferences(vi.fn(), undefined, connection)

        try {
            const button = [...page.el.querySelectorAll('button')].find(item => item.textContent?.trim() === 'Connect Codex')!
            const section = button.closest('section')!
            button.click()
            await vi.advanceTimersByTimeAsync(0)
            expect(section.textContent).toContain('Waiting to reconnect.')
            expect(section.querySelector('code')?.textContent).toBe('ABCD-1234')
            expect(button.disabled).toBe(true)

            await vi.advanceTimersByTimeAsync(2000)
            expect(section.textContent).toContain('Codex is connected to your ChatGPT account.')
            expect(button.hidden).toBe(true)
            expect(section.querySelector('code')?.textContent).toBe('')
            expect(connection.account).toHaveBeenCalledTimes(2)
            expect(connection.start).toHaveBeenCalledOnce()
            expect(connection.status.mock.calls.map(([requestId]) => requestId)).toEqual(['device-request', 'device-request'])
        } finally {
            page.destroy()
            vi.useRealTimers()
        }
    })

    it('checks the saved Codex connection when a transient outage lasts through code expiry', async () => {
        vi.useFakeTimers()
        const connection = {
            available: true,
            account: vi.fn().mockResolvedValue({ connected: false }),
            start: vi.fn().mockResolvedValue({
                requestId: 'device-request',
                userCode: 'ABCD-1234',
                expiresAt: Date.now() + 900,
                verificationUrl: 'https://auth.openai.com/codex/device',
            }),
            status: vi.fn().mockResolvedValue('unavailable'),
            cancel: vi.fn(),
        }
        const { page } = renderPreferences(vi.fn(), undefined, connection)

        try {
            const button = [...page.el.querySelectorAll('button')].find(item => item.textContent?.trim() === 'Connect Codex')!
            const section = button.closest('section')!
            button.click()
            await vi.advanceTimersByTimeAsync(900)
            expect(section.textContent).toContain('The sign-in code expired.')
            expect(section.querySelector('code')?.textContent).toBe('')
            expect(button.disabled).toBe(false)
            expect(connection.account).toHaveBeenCalledTimes(2)
            expect(connection.status).toHaveBeenCalledOnce()
            expect(connection.start).toHaveBeenCalledOnce()
        } finally {
            page.destroy()
            vi.useRealTimers()
        }
    })

    it.each(['start', 'status'] as const)('shows full runner storage and stops Codex sign-in after %s fails', async (operation) => {
        vi.useFakeTimers()
        const connection = {
            available: true,
            account: vi.fn().mockResolvedValue({ connected: false }),
            start: vi.fn().mockResolvedValue({
                requestId: 'device-request',
                userCode: 'ABCD-1234',
                expiresAt: Date.now() + 60000,
                verificationUrl: 'https://auth.openai.com/codex/device',
            }),
            status: vi.fn().mockResolvedValueOnce('pending'),
            cancel: vi.fn(),
        }
        connection[operation].mockRejectedValue(new CodexStorageFullError())
        const { page } = renderPreferences(vi.fn(), undefined, connection)

        try {
            const button = [...page.el.querySelectorAll('button')].find(item => item.textContent?.trim() === 'Connect Codex')!
            const section = button.closest('section')!
            button.click()

            if (operation === 'status') {
                await vi.advanceTimersByTimeAsync(0)
                expect(section.querySelector('code')?.textContent).toBe('ABCD-1234')
            }

            await vi.advanceTimersByTimeAsync(6000)
            expect(section.textContent).toContain('The Codex runner is out of disk space.')
            expect(section.textContent).toContain('connect again for a new code.')
            expect(section.querySelector('code')?.textContent).toBe('')
            expect(button.disabled).toBe(false)
            expect(connection.status).toHaveBeenCalledTimes(operation === 'status' ? 2 : 0)
            expect(connection.start).toHaveBeenCalledOnce()
        } finally {
            page.destroy()
            vi.useRealTimers()
        }
    })

    it('opens the browser sign-in only when the user clicks Connect Claude Code', async () => {
        const open = vi.fn<OpenBrowserAgent>(async () => {})
        const { page } = renderPreferences(vi.fn(), {
            available: true,
            open,
        })
        const button = [...page.el.querySelectorAll('button')].find(item => item.textContent?.trim() === 'Connect Claude Code')
        expect(button?.closest('section')?.hidden).toBe(false)
        expect(open).not.toHaveBeenCalled()
        button!.click()
        await vi.waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), expect.objectContaining({ onTerminal: expect.any(Function) })))
        expect(page.el.textContent).toContain('Continue in the Claude sign-in tab.')
        page.destroy()
    })

    it('offers one terminal action when Connect Claude Code is clicked repeatedly', async () => {
        const approval = Promise.withResolvers<void>()
        const open = vi.fn<OpenBrowserAgent>(async (_signal, options) => {
            options?.onTerminal?.({
                expiresAt: Date.now() + 60_000,
                open: vi.fn(),
            })
            await approval.promise
        })
        const { page } = renderPreferences(vi.fn(), {
            available: true,
            open,
        })
        document.body.append(page.el)

        try {
            const connect = [...page.el.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Connect Claude Code')!
            const section = connect.closest('section')!
            connect.click()
            connect.click()
            connect.click()

            expect(open).toHaveBeenCalledOnce()
            expect(connect.disabled).toBe(true)
            expect(section.querySelectorAll('[role="status"]')).toHaveLength(1)
            expect(section.querySelector('[role="status"]')?.textContent).toBe('Opening the Claude sign-in page…')
            expect(section.textContent?.match(/open (?:the )?claude code terminal/giu)).toHaveLength(1)
            expect([...section.querySelectorAll('button:not([hidden])')].map(button => button.textContent?.trim())).toContain('Open Claude Code terminal')

            approval.resolve()
            await vi.waitFor(() => expect(section.querySelector('[role="status"]')?.textContent).toContain('Continue in the Claude sign-in tab.'))
            expect(section.textContent?.match(/open (?:the )?claude code terminal/giu)).toHaveLength(1)
        } finally {
            approval.resolve()
            page.destroy()
        }
    })

    it('keeps the connection action hidden when the local API is unavailable', () => {
        const { page } = renderPreferences(vi.fn())
        const button = [...page.el.querySelectorAll('button')].find(item => item.textContent?.trim() === 'Connect Claude Code')
        expect(button?.closest('section')?.hidden).toBe(true)
        page.destroy()
    })

    it('reads the saved Claude sign-in on entry and rechecks it on focus', async () => {
        const open = vi.fn<OpenBrowserAgent>(async () => {})
        const account = vi.fn().mockResolvedValueOnce('signed-in').mockResolvedValueOnce('signed-out')
        const { page } = renderPreferences(vi.fn(), {
            available: true,
            open,
            account,
        })

        try {
            const connect = [...page.el.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Connect Claude Code')!
            const section = connect.closest('section')!
            const status = section.querySelector('[role="status"]')
            const icon = section.querySelector('.user-portal-provider-icon svg.regular-claude')
            await vi.waitFor(() => expect(status?.textContent).toBe('Claude Code is connected.'))
            expect(connect.hidden).toBe(true)
            expect(icon).toBeTruthy()
            expect(account).toHaveBeenCalledOnce()

            window.dispatchEvent(new Event('focus'))
            await vi.waitFor(() => expect(status?.textContent).toBe('Claude Code is signed out.'))
            expect(connect.hidden).toBe(false)
            expect(section.querySelector('.user-portal-provider-icon svg.regular-claude')).toBe(icon)
            expect(account).toHaveBeenCalledTimes(2)
            expect(open).not.toHaveBeenCalled()
        } finally {
            page.destroy()
        }

        window.dispatchEvent(new Event('focus'))
        expect(account).toHaveBeenCalledTimes(2)
    })

    it('rechecks while a Claude terminal sign-in is pending and clears instructions on connection', async () => {
        vi.useFakeTimers()
        const openTerminal = vi.fn()
        const signedOut = Promise.withResolvers<'signed-out'>()
        const account = vi.fn()
            .mockResolvedValueOnce('signed-out')
            .mockReturnValueOnce(signedOut.promise)
            .mockResolvedValueOnce('signed-in')
        const open = vi.fn<OpenBrowserAgent>(async (_signal, options) => {
            options?.onTerminal?.({
                expiresAt: Date.now() + 1_000,
                leaseExpiresAt: Date.now() + 60_000,
                open: openTerminal,
            })
        })
        const { page } = renderPreferences(vi.fn(), {
            available: true,
            open,
            account,
        })

        try {
            const buttons = [...page.el.querySelectorAll('button')]
            const connect = buttons.find(button => button.textContent?.trim() === 'Connect Claude Code')!
            const terminal = buttons.find(button => button.textContent?.trim() === 'Open Claude Code terminal')!
            const status = connect.closest('section')?.querySelector('[role="status"]')
            await vi.advanceTimersByTimeAsync(0)
            connect.click()
            await vi.advanceTimersByTimeAsync(0)
            expect(terminal.hidden).toBe(false)
            terminal.click()
            expect(openTerminal).toHaveBeenCalledOnce()
            expect(status?.textContent).toContain('paste it into the Claude Code terminal')
            window.dispatchEvent(new Event('focus'))
            window.dispatchEvent(new Event('focus'))
            expect(account).toHaveBeenCalledTimes(2)

            signedOut.resolve('signed-out')
            await vi.advanceTimersByTimeAsync(1_000)
            expect(account).toHaveBeenCalledTimes(2)
            expect(status?.textContent).toContain('paste it into the Claude Code terminal')
            await vi.advanceTimersByTimeAsync(4_000)
            expect(account).toHaveBeenCalledTimes(3)
            expect(status?.textContent).toBe('Claude Code is connected.')
            expect(terminal.hidden).toBe(true)
            expect(connect.hidden).toBe(true)
            await vi.advanceTimersByTimeAsync(60_000)
            expect(status?.textContent).toBe('Claude Code is connected.')
            expect(account).toHaveBeenCalledTimes(3)
            expect(openTerminal).toHaveBeenCalledOnce()
            expect(open).toHaveBeenCalledOnce()
        } finally {
            signedOut.resolve('signed-out')
            page.destroy()
            vi.useRealTimers()
        }
    })

    it('opens the waiting terminal only if the user asks, even before approval is ready', async () => {
        const openTerminal = vi.fn()
        const pending = Promise.withResolvers<void>()
        const open = vi.fn<OpenBrowserAgent>(async (_signal, options) => {
            options?.onTerminal?.({
                expiresAt: Date.now() + 60_000,
                open: openTerminal,
            })

            await pending.promise
        })
        const { page } = renderPreferences(vi.fn(), {
            available: true,
            open,
        })
        const buttons = [...page.el.querySelectorAll('button')]
        const connect = buttons.find(item => item.textContent?.trim() === 'Connect Claude Code')
        const fallback = buttons.find(item => item.textContent?.trim() === 'Open Claude Code terminal')
        expect(fallback?.hidden).toBe(true)
        connect!.click()
        expect(fallback?.hidden).toBe(false)
        expect(connect?.disabled).toBe(true)
        expect(openTerminal).not.toHaveBeenCalled()
        expect(fallback?.hasAttribute('href')).toBe(false)

        fallback!.click()
        expect(openTerminal).toHaveBeenCalledOnce()
        expect(fallback?.hidden).toBe(true)
        const [signal] = open.mock.calls[0]!
        expect(signal.aborted).toBe(true)
        expect(page.el.textContent).toContain('paste it into the Claude Code terminal')
        pending.resolve()
        page.destroy()
    })

    it('clears the pending terminal button after the Settings account changes', async () => {
        const openTerminal = vi.fn()
        const open = vi.fn<OpenBrowserAgent>(async (_signal, options) => {
            options?.onTerminal?.({
                expiresAt: Date.now() + 60_000,
                open: openTerminal,
            })
        })
        const {
            page,
            userStore,
        } = renderPreferences(vi.fn(), {
            available: true,
            open,
        })
        const buttons = [...page.el.querySelectorAll('button')]
        const connect = buttons.find(item => item.textContent?.trim() === 'Connect Claude Code')
        const fallback = buttons.find(item => item.textContent?.trim() === 'Open Claude Code terminal')
        connect!.click()
        await vi.waitFor(() => expect(page.el.textContent).toContain('Continue in the Claude sign-in tab.'))
        expect(fallback?.hidden).toBe(false)
        userStore.setDataValues({ userId: 'user-2' })
        expect(fallback?.hidden).toBe(true)
        fallback!.click()
        expect(openTerminal).not.toHaveBeenCalled()
        expect(connect?.disabled).toBe(false)
        page.destroy()
    })

    it('reports capacity without claiming Claude sign-in completed', async () => {
        const error = new Error('private runner details')
        const open = vi.fn(async () => {
            throw error
        })
        const failureMessage = vi.fn(() => 'Claude Code is at capacity.')
        const { page } = renderPreferences(vi.fn(), {
            available: true,
            open,
            failureMessage,
        })
        const button = [...page.el.querySelectorAll('button')].find(item => item.textContent?.trim() === 'Connect Claude Code')
        button!.click()
        await vi.waitFor(() => expect(page.el.textContent).toContain('Claude Code is at capacity.'))
        expect(failureMessage).toHaveBeenCalledExactlyOnceWith(error)
        expect(page.el.textContent).not.toContain('private runner details')
        expect(button?.disabled).toBe(false)
        page.destroy()
    })

    it('scopes a replacement lead grant to the participant and session in the preferences link', async () => {
        const originalUrl = window.location.href
        const query = new URLSearchParams({
            organizationId: 'organization',
            workspaceId: 'workspace',
            conversationAssetId: 'conversation',
            sessionGeneration: '17',
            participantId: 'lost-lead',
            participantName: 'Lead agent',
        })
        window.history.replaceState(null, '', `/preferences?${  query.toString()}`)
        const request = vi.fn(async (_subject, payload) => {
            const {
                baseRevision,
                ...content
            } = payload.preferences.orchestration

            return { orchestration: {
                revision: baseRevision + 1,
                ...content,
            } }
        })
        const {
            page,
            userStore,
        } = renderPreferences(request)

        try {
            const profile = page.el.querySelector<HTMLSelectElement>('[name="helper-profile"]')!
            const purpose = page.el.querySelector<HTMLSelectElement>('[name="helper-purpose"]')!
            const limit = page.el.querySelector<HTMLInputElement>('[name="helper-launch-limit"]')!
            await vi.waitFor(() => expect(profile.options).toHaveLength(2))
            expect(profile.form?.hidden).toBe(false)
            expect(page.el.textContent).toContain('Lead agent')
            profile.selectedIndex = 1
            purpose.value = 'takeover'
            limit.value = '2'
            profile.form!.dispatchEvent(new Event('submit', { cancelable: true }))

            await vi.waitFor(() => expect(userStore.getData('preferences')?.orchestration?.launchGrants).toMatchObject([{
                organizationId: 'organization',
                workspaceId: 'workspace',
                conversationAssetId: 'conversation',
                sessionGeneration: 17,
                parentParticipantId: 'lost-lead',
                purpose: 'takeover',
                runnerId: 'test-runner',
                profileId: 'test-helper',
                maxLaunches: 2,
            }]))
        } finally {
            page.destroy()
            window.history.replaceState(null, '', originalUrl)
        }
    })

    it('saves orchestration defaults with the current base revision and preserves old settings', async () => {
        const request = vi.fn(async (_subject, payload) => {
            const {
                baseRevision,
                ...content
            } = payload.preferences.orchestration

            return { orchestration: {
                revision: baseRevision + 1,
                ...content,
            } }
        })
        const {
            page,
            userStore,
        } = renderPreferences(request)
        userStore.setDataValues({ preferences: { appearance: 'system' } })

        try {
            const placement = page.el.querySelector<HTMLSelectElement>('[name="launch-placement"]')!
            const recovery = page.el.querySelector<HTMLSelectElement>('[name="lead-recovery"]')!
            const clarification = page.el.querySelector<HTMLSelectElement>('[name="clarification-recipient"]')!
            const grace = page.el.querySelector<HTMLInputElement>('[name="disconnect-grace-seconds"]')!
            const tiers = page.el.querySelector<HTMLSelectElement>('[name="eligible-model-tiers"]')!
            await vi.waitFor(() => expect(tiers.options).toHaveLength(1))
            expect(clarification.value).toBe('assigner')
            placement.value = 'customer'
            recovery.value = 'takeover'
            clarification.value = 'lead'
            const interval = page.el.querySelector<HTMLInputElement>('[name="heartbeat-interval-seconds"]')!
            const misses = page.el.querySelector<HTMLInputElement>('[name="heartbeat-missed-threshold"]')!
            expect([interval.placeholder, misses.placeholder]).toEqual(['10', '3'])
            interval.value = '2.5'
            misses.value = '4'
            grace.value = '4.5'
            tiers.options[0]!.selected = true
            expect(interval.checkValidity()).toBe(true)
            grace.dispatchEvent(new Event('input', { bubbles: true }))
            placement.form!.dispatchEvent(new Event('submit', { cancelable: true }))

            await vi.waitFor(() => expect(userStore.getData('preferences')).toMatchObject({
                appearance: 'system',
                orchestration: {
                    revision: 1,
                    defaults: {
                        placement: 'customer',
                        attemptHeartbeat: {
                            intervalMs: 2500,
                            missedThreshold: 4,
                        },
                        clarificationRecipient: 'lead',
                        recovery: {
                            onLeadLoss: 'takeover',
                            graceMs: 4500,
                            eligibleTierIds: ['terra'],
                        },
                    },
                },
            }))
        } finally {
            page.destroy()
        }
    })

    it('requires reloading when another editor has changed permissions', async () => {
        const request = vi.fn(async () => ({ error: 'ACCOUNT_ORCHESTRATION_PREFERENCES_STALE' }))
        const {
            page,
            userStore,
        } = renderPreferences(request)

        try {
            const placement = page.el.querySelector<HTMLSelectElement>('[name="launch-placement"]')!
            placement.value = 'lixpi-hosted'
            placement.dispatchEvent(new Event('input', { bubbles: true }))
            placement.form!.dispatchEvent(new Event('submit', { cancelable: true }))

            await vi.waitFor(() => expect(page.el.textContent).toContain('Reload preferences'))
            expect(placement.disabled).toBe(true)
            const reload = [...page.el.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Reload preferences')!
            reload.click()
            await vi.waitFor(() => expect(userStore.getData('preferences')?.orchestration?.revision).toBe(3))
            expect(placement.value).toBe('')
        } finally {
            page.destroy()
        }
    })

    it('saves appearance and agent behavior independently to the account', async () => {
        const request = vi.fn(async (_subject, payload) => payload.preferences)
        const {
            page,
            userStore,
            appearance,
            contextMode,
            midRunPolicy,
            appearanceForm,
            agentForm,
        } = renderPreferences(request)

        try {
            appearance.value = 'one-dark-pro-mariana'
            appearance.dispatchEvent(new Event('change', { bubbles: true }))
            appearanceForm.dispatchEvent(new Event('submit', { cancelable: true }))

            await vi.waitFor(() => expect(userStore.getData('preferences')).toEqual({
                appearance: 'one-dark-pro-mariana',
            }))

            contextMode.value = 'mixed'
            midRunPolicy.value = 'queue'
            midRunPolicy.dispatchEvent(new Event('change', { bubbles: true }))
            agentForm.dispatchEvent(new Event('submit', { cancelable: true }))

            await vi.waitFor(() => expect(userStore.getData('preferences')).toEqual({
                appearance: 'one-dark-pro-mariana',
                agent: {
                    contextMode: 'mixed',
                    midRunPolicy: 'queue',
                },
            }))
            expect(request.mock.calls.filter(([subject]) => subject === NATS_SUBJECTS.USER_SUBJECTS.UPDATE_PREFERENCES)).toEqual([
                [NATS_SUBJECTS.USER_SUBJECTS.UPDATE_PREFERENCES, {
                    token: 'access-token',
                    preferences: { appearance: 'one-dark-pro-mariana' },
                }],
                [NATS_SUBJECTS.USER_SUBJECTS.UPDATE_PREFERENCES, {
                    token: 'access-token',
                    preferences: {
                        agent: {
                            contextMode: 'mixed',
                            midRunPolicy: 'queue',
                        },
                    },
                }],
            ])
        } finally {
            page.destroy()
        }
    })

    it('keeps an unsaved selection available for retry when the server rejects the write', async () => {
        const request = vi.fn(async () => ({ error: 'ACCOUNT_ADMISSION_UNAVAILABLE' }))
        const {
            page,
            userStore,
            appearance,
            appearanceForm,
        } = renderPreferences(request)

        try {
            appearance.value = 'system'
            appearance.dispatchEvent(new Event('change', { bubbles: true }))
            appearanceForm.dispatchEvent(new Event('submit', { cancelable: true }))

            await vi.waitFor(() => expect(page.el.textContent).toContain('Could not save. Try again.'))
            expect(appearance.value).toBe('system')
            expect(appearanceForm.querySelector('button')?.disabled).toBe(false)
            expect(userStore.getData('preferences')).toBeUndefined()
        } finally {
            page.destroy()
        }
    })
})
