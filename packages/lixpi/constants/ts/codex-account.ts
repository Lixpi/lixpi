export type CodexAccountActor = {
    customerId: string
    profileScope: string
}
export type CodexDeviceSession = {
    requestId: string
    verificationUrl: string
    userCode: string
    expiresAt: number
}
export type CodexLoginStatus = { state: 'pending' | 'signed-in' | 'expired' | 'failed' }
export type CodexAccountStatus = {
    state: 'signed-in' | 'signed-out'
    planType?: string
}
export type CodexAccountControl = CodexAccountActor & {
    kind: 'codex-account'
    action: 'start' | 'status' | 'cancel' | 'account'
    requestId: string
}
export type CodexAccountFailure = 'busy' | 'unavailable' | 'not-found' | 'invalid' | 'storage-full'
export type CodexAccountReply = (CodexAccountActor & {
    ok: true
    requestId: string
    session?: CodexDeviceSession
    login?: CodexLoginStatus
    account?: CodexAccountStatus
}) | {
    ok: false
    code: CodexAccountFailure
}

export const codexAccountKey = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
export const codexCustomerId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value)
const paidPlans = new Set([
    'go',
    'plus',
    'pro',
    'prolite',
    'promax',
    'team',
    'self_serve_business_prolite',
    'self_serve_business_usage_based',
    'business',
    'ent26',
    'enterprise_cbp_automation',
    'enterprise_cbp_usage_based',
    'enterprise',
    'edu',
    'edu_plus',
    'edu_pro',
    'sci',
    'sci_plus',
])
export const paidCodexAccount = (plan: unknown): boolean => typeof plan === 'string' && paidPlans.has(plan)
export const codexVerificationUrl = (value: unknown): value is string => value === 'https://auth.openai.com/codex/device'
export const codexUserCode = (value: unknown): value is string => typeof value === 'string' && /^[A-Z0-9-]{4,20}$/u.test(value)
