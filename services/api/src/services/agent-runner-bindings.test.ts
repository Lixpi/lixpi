import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import { getAgentRunnerClaudeProfileScope } from './account-orchestration-options.ts'
import { runnerSignInAllows } from './agent-runner-bindings.ts'
import { RunnerAccountIdentity } from './runner-account-identity.ts'

const issuer = 'https://identity.example/'
const userId = 'auth0|human'
const identity = RunnerAccountIdentity.fromClaims({
    iss: issuer,
    sub: userId,
})!
const otherIdentity = RunnerAccountIdentity.fromClaims({
    iss: issuer,
    sub: 'auth0|other',
})
const profileScope = getAgentRunnerClaudeProfileScope(
    'test',
    identity.identityKey,
)
const binding = {
    claudeProfileScope: profileScope,
    codexProfileScope: profileScope,
    userId,
}

beforeEach(() => {
    vi.stubEnv('STAGE', 'test')
    vi.stubEnv('ENVIRONMENT', 'local')
})
afterEach(() => vi.unstubAllEnvs())

// =============================================================================
// RUNNER SIGN-IN IDENTITY
// =============================================================================

describe('runner sign-in identity', () => {
    it('accepts standalone sign-in only from the verified identity of the current execution', () => {
        vi.stubEnv('ACCOUNT_ADMISSION_ENABLED', 'false')

        expect(runnerSignInAllows(
            binding,
            userId,
            identity,
        )).toBe(false)
        expect(RunnerAccountIdentity.run(
            identity,
            () => runnerSignInAllows(
                binding,
                userId,
            ),
        )).toBe(true)
        expect(RunnerAccountIdentity.run(
            otherIdentity,
            () => runnerSignInAllows(
                binding,
                userId,
                identity,
            ),
        )).toBe(false)
        expect(RunnerAccountIdentity.run(
            identity,
            () => runnerSignInAllows(
                {
                    ...binding,
                    userId: 'auth0|other',
                },
                userId,
            ),
        )).toBe(false)
    })

    it('keeps accepting the admitted account when account enforcement is enabled', () => {
        vi.stubEnv('ACCOUNT_ADMISSION_ENABLED', 'true')

        expect(runnerSignInAllows(
            binding,
            userId,
            identity,
        )).toBe(true)
        expect(runnerSignInAllows(
            binding,
            userId,
        )).toBe(false)
    })
})
