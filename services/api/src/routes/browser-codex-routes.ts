import {
    Router,
    type Request,
    type Response,
} from 'express'
import { authenticateRunnerSettingsAccount } from './runner-settings-account.ts'
import {
    type createCodexAccountPort,
} from '../services/codex-account-connection.ts'

type Options = {
    settingsOrigin: string
    stage: string
    account: ReturnType<typeof createCodexAccountPort>
    authenticate?: typeof authenticateRunnerSettingsAccount
}

export const createBrowserCodexRoutes = ({
    settingsOrigin,
    stage,
    account,
    authenticate = authenticateRunnerSettingsAccount,
}: Options): Router => {
    const router = Router({
        caseSensitive: true,
        strict: true,
    })

    router.use((
        request,
        response,
        next,
    ) => {
        response.setHeader('Cache-Control', 'no-store')
        response.setHeader('Referrer-Policy', 'no-referrer')
        response.vary('Origin')

        if (request.get('Origin') !== settingsOrigin) {
            response.status(403).end()

            return
        }

        response.setHeader('Access-Control-Allow-Origin', settingsOrigin)
        response.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
        response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type')

        if (request.method === 'OPTIONS') {
            response.status(204).end()

            return
        }

        next()
    })

    const handle = (operation: 'account' | 'start' | 'status' | 'cancel') => async (request: Request, response: Response) => {
        const principal = await authenticate(request, stage)

        if (!principal) {
            response.status(401).end()

            return
        }

        const actor = {
            customerId: principal.customerId,
            profileScope: principal.scope,
        }

        try {
            if (operation === 'account') {
                const {
                    state,
                    planType,
                } = await account.account(actor)
                response.json({
                    state,
                    ...(planType && { planType }),
                })

                return
            }

            if (operation === 'start') {
                const {
                    requestId,
                    userCode,
                    verificationUrl,
                    expiresAt,
                } = await account.start(actor)
                response.status(201).json({
                    requestId,
                    userCode,
                    verificationUrl,
                    expiresAt,
                })

                return
            }

            const id = request.params.requestId

            if (
                typeof id !== 'string'
                || !/^[A-Za-z0-9_-]{1,128}$/u.test(id)
            ) {
                response.status(400).end()

                return
            }

            if (operation === 'cancel') {
                await account.cancel(actor, id)
                response.status(204).end()

                return
            }

            const { state } = await account.status(actor, id)
            response.json({ state })
        } catch (error) {
            const code = error
                && typeof error === 'object'
                && 'code' in error
                ? error.code
                : undefined
            const status = code === 'storage-full'
                ? 507
                : code === 'busy'
                    ? 429
                    : code === 'not-found'
                        ? 404
                        : code === 'invalid'
                            ? 400
                            : 503
            response.status(status).end()
        }
    }

    router.get(
        '/account',
        handle('account'),
    )
    router.post(
        '/sessions',
        handle('start'),
    )
    router.get(
        '/sessions/:requestId',
        handle('status'),
    )
    router.delete(
        '/sessions/:requestId',
        handle('cancel'),
    )

    return router
}
