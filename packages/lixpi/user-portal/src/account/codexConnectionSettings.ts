import {
    CodexStorageFullError,
    type CodexSettingsConnection,
    type CodexDeviceLogin,
    type CodexLoginState,
} from '@lixpi/auth-client'
import { gptAvatarIcon } from '@lixpi/ui-kit/svg'
import { createGentelellaButton } from '@lixpi/ui-kit-gentelella/components/button'
import { createDocumentHtml } from '@lixpi/ui-primitives/dom'

const storageFullSignInMessage = (error: CodexStorageFullError): string =>
    `${error.message} Free space on the runner, then connect again for a new code.`
const codexConnected = 'Codex is connected to your ChatGPT account.'
const accountUnavailable = 'Could not check the saved Codex connection.'

export class CodexConnectionSettings {
    readonly el: HTMLElement
    private readonly status: HTMLElement
    private readonly device: HTMLAnchorElement
    private readonly code: HTMLElement
    private readonly connectButton: ReturnType<typeof createGentelellaButton>
    private readonly cancelButton: ReturnType<typeof createGentelellaButton>
    private accountRead?: AbortController
    private request?: AbortController
    private timer?: ReturnType<typeof setTimeout>
    private login?: CodexDeviceLogin
    private userId?: string

    constructor(
        document: Document,
        private readonly connection?: CodexSettingsConnection,
    ) {
        const html = createDocumentHtml(document)
        this.connectButton = createGentelellaButton({
            document,
            label: 'Connect Codex',
            type: 'button',
            onClick: () => void this.start(),
        })
        this.cancelButton = createGentelellaButton({
            document,
            label: 'Cancel sign-in',
            type: 'button',
            onClick: () => void this.cancel(),
        })
        this.status = html`
            <p
                role="status"
                className="user-portal-preference-status"
            ></p>
        ` as HTMLElement
        this.device = html`
            <a
                target="_blank"
                rel="noopener noreferrer"
            >Open OpenAI sign-in</a>
        ` as HTMLAnchorElement
        this.code = html`<code></code>` as HTMLElement
        this.el = html`
            <section
                className="user-portal-preference-form"
                hidden
            >
            <p className="user-portal-section-description user-portal-provider-description">
                <span
                    className="user-portal-provider-icon"
                    aria-hidden="true"
                    innerHTML=${gptAvatarIcon}
                ></span>
                Codex uses your ChatGPT plan.
            </p>
            <div className="user-portal-preference-actions">
                ${this.connectButton.el}
                ${this.device}
                ${this.code}
                ${this.cancelButton.el}
            </div>
            ${this.status}
        </section>
        ` as HTMLElement
        this.reset()
        document.defaultView?.addEventListener('focus', this.refreshAccount)
    }

    update(userId?: string): void {
        if (userId !== this.userId) {
            this.reset()
            this.status.textContent = ''
            this.userId = userId

            this.refreshAccount()
        }

        this.el.hidden = !userId || !this.connection?.available
    }

    private readonly refreshAccount = (): void => {
        if (
            !this.userId
            || !this.connection?.available
            || this.accountRead
            || this.request
        )
            return

        const read = new AbortController()
        this.accountRead = read
        void this.readAccount(read)
    }

    private async readAccount(read: AbortController): Promise<void> {
        try {
            const account = await this.connection?.account(read.signal)

            if (
                read.signal.aborted
                || !account
            )
                return

            if (account.connected)
                this.showConnected(account.planType ? `Connected to ChatGPT (${account.planType}).` : 'Connected to ChatGPT.')
            else if (
                this.connectButton.el.hidden
                || this.status.textContent === accountUnavailable
            ) {
                this.connectButton.el.hidden = false
                this.status.textContent = ''
            }
        } catch {
            if (
                !read.signal.aborted
                && !this.status.textContent
            )
                this.status.textContent = accountUnavailable
        } finally {
            if (this.accountRead === read)
                this.accountRead = undefined
        }
    }

    private showConnected(message: string): void {
        this.reset()
        this.connectButton.el.hidden = true
        this.status.textContent = message
    }

    private reset(): void {
        this.accountRead?.abort()
        this.accountRead = undefined
        clearTimeout(this.timer)
        this.request?.abort()
        this.request = undefined
        this.login = undefined
        this.device.hidden = true
        this.device.removeAttribute('href')
        this.code.hidden = true
        this.code.textContent = ''
        this.cancelButton.el.hidden = true
        this.connectButton.el.hidden = false
        this.connectButton.setDisabled(false)
    }

    private async start(): Promise<void> {
        if (
            !this.userId
            || !this.connection
            || this.request
            || this.connectButton.el.hidden
        )
            return

        this.accountRead?.abort()
        const request = new AbortController()
        this.request = request
        this.connectButton.setDisabled(true)
        this.status.textContent = 'Requesting a sign-in code…'

        try {
            const login = await this.connection.start(request.signal)

            if (request.signal.aborted)
                return

            this.login = login
            this.device.href = login.verificationUrl
            this.code.textContent = login.userCode
            this.device.hidden = false
            this.code.hidden = false
            this.cancelButton.el.hidden = false
            this.status.textContent = 'Enter this code on the OpenAI sign-in page.'
            await this.poll(request, login)
        } catch (error) {
            if (!request.signal.aborted) {
                this.reset()
                this.status.textContent = error instanceof CodexStorageFullError
                    ? storageFullSignInMessage(error)
                    : error instanceof Error
                        ? error.message
                        : 'Codex sign-in failed.'
            }
        }
    }

    private async poll(
        request: AbortController,
        login: CodexDeviceLogin,
    ): Promise<void> {
        if (
            request.signal.aborted
            || !this.connection
        )
            return

        let state: CodexLoginState

        try {
            state = Date.now() >= login.expiresAt
                ? 'expired'
                : await this.connection.status(login.requestId, request.signal)
        } catch (error) {
            if (request.signal.aborted)
                return

            if (error instanceof CodexStorageFullError) {
                this.reset()
                this.status.textContent = storageFullSignInMessage(error)

                return
            }

            await this.reconcileAccount(request, 'Could not check the Codex sign-in request. Connect again to retry.')

            return
        }

        if (request.signal.aborted)
            return

        if (
            state === 'pending'
            || state === 'unavailable'
        ) {
            this.status.textContent = state === 'unavailable'
                ? 'Waiting to reconnect. You can still enter this code on the OpenAI sign-in page.'
                : 'Enter this code on the OpenAI sign-in page.'
            this.timer = setTimeout(
                () => void this.poll(request, login),
                Math.max(
                    0,
                    Math.min(2000, login.expiresAt - Date.now()),
                ),
            )

            return
        }

        if (state === 'signed-in') {
            this.showConnected(codexConnected)

            return
        }

        const signedOut = state === 'expired'
            ? 'The sign-in code expired. Connect again for a new code.'
            : state === 'missing'
                ? 'This sign-in request is no longer available. Connect again for a new code.'
                : 'Codex sign-in failed.'
        await this.reconcileAccount(request, signedOut)
    }

    private async reconcileAccount(
        request: AbortController,
        signedOut: string,
    ): Promise<void> {
        if (
            request.signal.aborted
            || !this.connection
        )
            return

        let message: string

        try {
            const account = await this.connection.account(request.signal)

            if (request.signal.aborted)
                return

            if (account.connected) {
                this.showConnected(codexConnected)

                return
            }

            message = signedOut
        } catch {
            message = 'Could not confirm the saved Codex connection. Reopen Preferences to check again.'
        }

        if (request.signal.aborted)
            return

        this.reset()
        this.status.textContent = message
    }

    private async cancel(): Promise<void> {
        const id = this.login?.requestId

        if (
            !id
            || !this.connection
        )
            return

        this.reset()
        const request = new AbortController()
        this.request = request
        this.connectButton.setDisabled(true)

        try {
            await this.connection.cancel(id, request.signal)

            if (!request.signal.aborted)
                this.status.textContent = 'Codex sign-in cancelled.'
        } catch {
            if (!request.signal.aborted)
                this.status.textContent = 'Could not confirm cancellation. The code expires automatically.'
        } finally {
            if (!request.signal.aborted)
                this.reset()
        }
    }

    destroy(): void {
        this.el.ownerDocument.defaultView?.removeEventListener('focus', this.refreshAccount)
        this.reset()
        this.connectButton.destroy()
        this.cancelButton.destroy()
    }
}
