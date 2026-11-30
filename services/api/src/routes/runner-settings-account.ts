import {
    type Request,
} from 'express'
import { getAccountIdentityKey } from '@lixpi/constants'
import { jwtVerifier } from '../helpers/auth.ts'
import {
    getAgentRunnerClaudeProfileScope,
    getAgentRunnerCustomerId,
} from '../services/account-orchestration-options.ts'

export const authenticateRunnerSettingsAccount = async (
    request: Request,
    stage: string,
    verify = jwtVerifier.verify,
    now = Date.now,
): Promise<{
    scope: string
    customerId: string
    expiresAt: number
} | undefined> => {
    const authorization = request.get('Authorization')

    if (!authorization?.startsWith('Bearer '))
        return undefined

    try {
        const {
            decoded,
            error,
        } = await verify(
            authorization.slice(7),
        )

        if (
            error
            || typeof decoded?.iss !== 'string'
            || typeof decoded.sub !== 'string'
            || typeof decoded.exp !== 'number'
        )
            return undefined

        const expiresAt = decoded.exp * 1000
        const identityKey = getAccountIdentityKey(decoded.iss, decoded.sub)

        return Number.isFinite(expiresAt)
            && expiresAt > now()
            ? {
                scope: getAgentRunnerClaudeProfileScope(stage, identityKey),
                customerId: getAgentRunnerCustomerId(identityKey),
                expiresAt,
            }
            : undefined
    } catch {
        return undefined
    }
}
