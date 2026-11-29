import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { connect } from '@nats-io/transport-node'
import {
    getAccountIdentityKey,
    getNatsUserInboxPrefix,
    NATS_SUBJECTS,
    type AgentOrchestrationOptions,
    type Workspace,
    type WorkspaceMeta,
} from '@lixpi/constants'
import { getAgentRunnerCustomerId } from '../services/account-orchestration-options.ts'

type LocalProfile = {
    profileId: string
    harness: 'codex' | 'claude-code'
    owner: string
    authModes?: string[]
    mcpRelay?: boolean
}

type Request = <T>(
    subject: string,
    payload: object,
    timeout?: number,
) => Promise<T>

export const connectAgentProofClient = async (identity: {
    server: string
    userId: string
    token: string
}) => {
    const open = async () => {
        // The broker re-admits browser clients every 60 seconds. Allow
        // enough time for an in-flight request to finish before expiry.
        const renewAt = Date.now() + 45_000
        const connection = await connect({
            servers: [identity.server],
            token: identity.token,
            inboxPrefix: getNatsUserInboxPrefix(identity.userId),
            reconnect: false,
            timeout: 5_000,
        })

        return {
            connection,
            renewAt,
        }
    }
    let lease = await open()
    const request: Request = async <T>(
        subject: string,
        payload: object,
        timeout = 8_000,
    ): Promise<T> => {
        if (
            lease.connection.isClosed()
            || Date.now() >= lease.renewAt
        ) {
            const next = await open()
            await lease.connection.close()
            lease = next
        }

        const reply = (await lease.connection.request(
            subject,
            JSON.stringify({
                ...payload,
                token: identity.token,
            }),
            { timeout },
        )).json<T & { error?: unknown }>()

        if (reply.error) {
            const code = typeof reply.error === 'string'
                ? reply.error
                : (reply.error as { code?: unknown }).code

            throw new Error(
                `The authenticated request to ${subject} was rejected${typeof code === 'string'
                    && /^[A-Z0-9_-]{1,80}$/u.test(code)
                    ? ` (${code})`
                    : ''}.`,
            )
        }

        return reply
    }

    return {
        request,
        close: async () => await lease.connection.close(),
    }
}

export const readShelbyLocalProofIdentity = async () => {
    const env = parseEnv(
        readFileSync('/run/nats-test.env', 'utf8'),
    )

    if (
        env.STAGE !== 'Shelby-local'
        || env.ENVIRONMENT !== 'local'
        || !env.AUTH0_API_IDENTIFIER
    )
        throw new Error('This proof requires the existing Shelby-local LocalAuth0 deployment.')

    const response = await fetch(
        'http://lixpi-localauth0:3000/oauth/token',
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                client_id: 'client_id',
                client_secret: 'client_secret',
                audience: env.AUTH0_API_IDENTIFIER,
                grant_type: 'client_credentials',
            }),
            signal: AbortSignal.timeout(5_000),
        },
    )

    if (!response.ok)
        throw new Error('LocalAuth0 rejected the documented local test token request.')

    const { access_token: token } = (await response.json()) as { access_token: string }
    const claims = JSON.parse(
        Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8'),
    ) as {
        iss?: string
        sub?: string
    }

    if (
        !claims.iss
        || !claims.sub
    )
        throw new Error('The LocalAuth0 token has no account identity.')

    return {
        server: 'nats://lixpi-nats-1:4222',
        token,
        userId: claims.sub,
        identityKey: getAccountIdentityKey(claims.iss, claims.sub),
    }
}

export const readShelbyLocalAgentProof = async () => {
    const identity = await readShelbyLocalProofIdentity()
    const runner = JSON.parse(
        readFileSync('/run/live-proof-runner/runner.json', 'utf8'),
    ) as {
        runnerId: string
        location: string
        allowedCustomerIds: string[]
        profiles: LocalProfile[]
    }
    const customerId = getAgentRunnerCustomerId(identity.identityKey)

    if (
        runner.location !== 'customer'
        || !runner.allowedCustomerIds.includes(customerId)
    )
        throw new Error('The authenticated LocalAuth0 account does not match the existing customer runner enrollment.')

    const profile = (harness: LocalProfile['harness']) => {
        const candidates = runner.profiles.filter(
            profile =>
                profile.harness === harness && profile.owner === 'customer' && profile.authModes?.includes('customer-sign-in') && profile.mcpRelay,
        )

        if (candidates.length !== 1)
            throw new Error(`Shelby-local needs exactly one enrolled customer-sign-in ${harness} profile with MCP.`)

        return {
            runnerId: runner.runnerId,
            profileId: candidates[0]!.profileId,
        }
    }

    return {
        ...identity,
        profiles: {
            codex: profile('codex'),
            'claude-code': profile('claude-code'),
        },
    }
}

export const verifyShelbyLocalEnrollment = async (
    request: Request,
    local: Awaited<ReturnType<typeof readShelbyLocalAgentProof>>,
): Promise<void> => {
    const account = await request<{
        userId: string
        agentOrchestrationOptions?: AgentOrchestrationOptions
    }>(NATS_SUBJECTS.USER_SUBJECTS.GET_USER, { includeAgentOrchestrationOptions: true })
    const enrolled = account.agentOrchestrationOptions

    if (
        account.userId !== local.userId
        || !enrolled?.enrollmentAvailable
        || !Object.values(local.profiles).every(
            profile => enrolled.profiles.some(
                choice => choice.location === 'customer' && choice.runnerId === profile.runnerId && choice.profileId === profile.profileId,
            ),
        )
    )
        throw new Error('The normal authenticated application endpoint does not expose both runner profiles to this account.')

}

export const createShelbyLocalProofWorkspace = async (request: Request): Promise<WorkspaceMeta> => {
    const { workspace } = await request<{ workspace: WorkspaceMeta }>(
        NATS_SUBJECTS.WORKSPACE_SUBJECTS.CREATE_WORKSPACE,
        {
            name: `Agent session acceptance ${randomUUID()}`,
        },
    )

    if (
        !workspace?.workspaceId
        || !workspace.organizationId
    )
        throw new Error('The application did not create a disposable workspace.')

    return workspace
}

export const seedShelbyLocalProofEffects = async (
    request: Request,
    workspace: WorkspaceMeta,
) => {
    const {
        workspaceId,
        organizationId,
    } = workspace
    const nodeIds: string[] = []

    for (const title of ['Original correction target', 'Replacement correction target']) {
        const assetId = randomUUID()
        const nodeId = randomUUID()
        const asset = await request<{ assetId: string }>(
            NATS_SUBJECTS.ASSET_SUBJECTS.CREATE,
            {
                assetId,
                title,
                organizationId,
                primaryCategory: 'document',
                originWorkspaceId: workspaceId,
                scope: 'workspace',
                scopeOwnerId: workspaceId,
            },
        )

        if (asset.assetId !== assetId)
            throw new Error('The application did not create the requested disposable Canvas asset.')

        const current = await request<Workspace>(NATS_SUBJECTS.WORKSPACE_SUBJECTS.GET_WORKSPACE, { workspaceId })
        const expectedCanvasStateUpdatedAt = current.canvasStateUpdatedAt ?? current.updatedAt
        const attached = await request<{
            assetId?: string
            nodeIds?: string[]
        }>(
            NATS_SUBJECTS.ASSET_SUBJECTS.ATTACH,
            {
                assetId,
                workspaceId,
                nodeId,
                workspaceMutation: {
                    expectedCanvasStateUpdatedAt,
                    canvasStateUpdatedAt: Math.max(
                        Date.now(),
                        expectedCanvasStateUpdatedAt + 1,
                    ),
                    canvasState: {
                        ...current.canvasState,
                        nodes: [...current.canvasState.nodes, {
                            nodeId,
                            assetId,
                            type: 'document',
                            position: {
                                x: 100 + nodeIds.length * 400,
                                y: 100,
                            },
                            dimensions: {
                                width: 320,
                                height: 180,
                            },
                        }],
                    },
                },
            },
        )

        if (
            attached.assetId !== assetId
            || !attached.nodeIds?.includes(nodeId)
        )
            throw new Error('The application did not attach the disposable Canvas node.')

        nodeIds.push(nodeId)
    }

    const [original, corrected] = nodeIds

    return {
        originalInstruction: `Move Canvas node ${original} eight times using the scoped edit_canvas_geometry tool. Each call must include only this node and an offset of x 10 and y 0. Wait for each receipt before starting the next call. Work only on that node until you receive the correction.`,
        correctionInstruction: `Stop editing ${original}. Use edit_canvas_geometry to move Canvas node ${corrected} to x 900 and y 300, then report what you changed.`,
        originalTool: 'edit_canvas_geometry',
        correctedTool: 'edit_canvas_geometry',
        originalResource: `node:${original}`,
        correctedResource: `node:${corrected}`,
        originalNodeId: original!,
        correctedNodeId: corrected!,
    }
}
