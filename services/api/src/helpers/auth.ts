import process from 'process'
import {
    createJwtVerifier,
    type JwtVerificationResult,
} from '@lixpi/auth-service'
import { AccountAdmission } from '../services/account-admission.ts'
import { AccountAdmissionRuntime } from '../services/account-admission-runtime.ts'
import {
    ACCOUNT_SETUP_CONFLICT,
    StandaloneAccountBootstrap,
} from '../services/standalone-account-bootstrap.ts'

const {
    AUTH0_API_IDENTIFIER,
    AUTH0_DOMAIN,
    MOCK_AUTH0,
    MOCK_AUTH0_DOMAIN,
    MOCK_AUTH0_JWKS_URI,
} = process.env
const isMockAuthEnabled = MOCK_AUTH0 === 'true'
const authDomain = AUTH0_DOMAIN?.replace(/\/+$/, '')
const issuer = isMockAuthEnabled ? `http://${MOCK_AUTH0_DOMAIN}/` : `${authDomain}/`
const signatureVerifier = createJwtVerifier({
    jwksUri: isMockAuthEnabled ? MOCK_AUTH0_JWKS_URI! : `${authDomain}/.well-known/jwks.json`,
    audience: AUTH0_API_IDENTIFIER!,
    issuer,
    algorithms: ['RS256'],
})

// Hosted admission and LocalAuth0 read their existing registration on every request.
// Standalone access creates an issuer-bound account after a verified human sign-in.
export const jwtVerifier = {
    verify: async (token: string): Promise<JwtVerificationResult> => {
        let result: JwtVerificationResult

        try {
            result = await signatureVerifier.verify(token)
        } catch {
            return { error: 'Invalid or expired token' }
        }

        if (
            result.error
            || !result.decoded
        )
            return result

        try {
            if (process.env.ACCOUNT_ADMISSION_ENABLED === 'true') {
                const runtime = AccountAdmissionRuntime.current()
                await runtime.admission.admitVerifiedToken(result.decoded)
                AccountAdmissionRuntime.current()
            } else if (isMockAuthEnabled) {
                if (process.env.ENVIRONMENT !== 'local')
                    return { error: 'ACCOUNT_ADMISSION_DENIED' }

                await AccountAdmission.forEnvironment(global.dynamoDBService, process.env).admitVerifiedToken(result.decoded)
            } else
                await new StandaloneAccountBootstrap(
                    global.dynamoDBService,
                    process.env,
                    issuer,
                ).ensureVerifiedAccount(result.decoded)

            return result
        } catch (error) {
            const message = error instanceof Error ? error.message : undefined

            if (
                message === ACCOUNT_SETUP_CONFLICT
                || message === 'ACCOUNT_ADMISSION_UNAVAILABLE'
            )
                return { error: message }

            if (
                process.env.ACCOUNT_ADMISSION_ENABLED !== 'true'
                && !isMockAuthEnabled
                && message !== 'ACCOUNT_ADMISSION_DENIED'
            )
                return { error: 'ACCOUNT_ADMISSION_UNAVAILABLE' }

            return { error: 'ACCOUNT_ADMISSION_DENIED' }
        }
    },
}

export const authenticateTokenOnRequest = async ({ token }: {
    token: string
    eventName?: string
    requireFreshVerification?: boolean
}): Promise<JwtVerificationResult> => {
    if (!token)
        return { error: 'No token provided' }

    return jwtVerifier.verify(token)
}
