import { createHash } from 'node:crypto'
import {
    type CapabilityActionAuthorizationContext,
    type WorkspaceArtifactToolPorts,
} from '@lixpi/capability-system/backend'
import { HeadlessProseMirrorEngine } from '@lixpi/prosemirror'
import { warn } from '@lixpi/debug-tools'
import AssetModel from '../models/asset.ts'
import { AgentToolInvocation } from '../llm/agent/agent-tool-invocation.ts'
import {
    apiDocumentKinds,
    documentKindForAsset,
} from '../prosemirror/document-kinds.ts'
import { AssetProseMirrorStepTransport } from '../prosemirror/asset-prosemirror-step-transport.ts'
import { AccountRequestContext } from '../services/account-request-context.ts'
import AssetDocumentService from '../services/asset-document-service.ts'
import { getAssetRequesterContext } from '../services/asset-requester-context.ts'
import { CanvasDocumentPublication } from '../services/canvas-document-publication.ts'
import { canvasLeaseTransaction } from '../services/canvas-collaboration-transaction.ts'
import { workspaceArtifacts } from '../services/workspace-artifacts.ts'
import { runWithWorkspaceCanvas } from '../services/workspace-canvas-scope.ts'
import { scopeAssetRequesterToWorkspace } from '../services/workspace-reference-scope.ts'
import { CanvasToolScope } from './canvas-tool-scope.ts'

const executionFor = (context: CapabilityActionAuthorizationContext) => {
    const execution = CanvasToolScope.current()
    const { job } = execution.owner

    if (
        context.origin !== 'model'
        || context.userId !== job.userId
        || context.workspaceId !== job.workspaceId
        || context.organizationId !== job.organizationId
        || context.conversationAssetId !== job.conversationAssetId
    )
        throw new Error('AGENT_WORKSPACE_ARTIFACT_SCOPE_DENIED')

    return execution
}

const scopedSession = async (context: CapabilityActionAuthorizationContext) => {
    const execution = executionFor(context)
    const { owner } = execution
    const { job } = owner
    const fences = async () =>
        await canvasLeaseTransaction.exit(async () => {
            owner.abort.signal.throwIfAborted()
            await execution.assertContextCurrent?.()

            return await owner.fences(execution.continuationEpoch)
        })
    await fences()

    return {
        execution,
        job,
        fences,
    }
}

const invocationRequestId = (
    context: CapabilityActionAuthorizationContext,
    documentId?: string,
) =>
    createHash('sha256').update(
        JSON.stringify([
            context.workspaceId,
            context.conversationAssetId,
            context.runId,
            AgentToolInvocation.current(),
            documentId,
        ]),
    ).digest('hex')

const standaloneDocument = async (
    context: CapabilityActionAuthorizationContext,
    documentId: string,
) => {
    const session = await scopedSession(context)
    const { job } = session
    const requester = scopeAssetRequesterToWorkspace(await getAssetRequesterContext(job.userId), job)
    await workspaceArtifacts.requireActive(
        job.workspaceId,
        'document',
        documentId,
    )
    const asset = await AssetModel.get({
        assetId: documentId,
        requester,
    })

    if (
        'error' in asset
        || asset.originWorkspaceId !== job.workspaceId
        || asset.organizationId !== job.organizationId
        || !asset.documents.content
    )
        throw new Error('WORKSPACE_DOCUMENT_NOT_FOUND')

    return {
        ...session,
        asset,
        requester,
    }
}

export const workspaceArtifactToolPorts: WorkspaceArtifactToolPorts = {
    targets: context => executionFor(context).turn,
    runOnCanvas: async (
        context,
        canvasId,
        work,
    ) => {
        const { job } = await scopedSession(context)
        await workspaceArtifacts.requireActive(
            job.workspaceId,
            'canvas',
            canvasId,
        )

        return await runWithWorkspaceCanvas(
            job.workspaceId,
            canvasId,
            work,
        )
    },
    catalog: async (context, request) => {
        const {
            execution,
            job,
            fences,
        } = await scopedSession(context)

        if (
            request.action !== 'list'
            && request.id
        )
            await execution.assertMutationTargets([request.id])

        const result = await canvasLeaseTransaction.run(
            fences,
            async () => await workspaceArtifacts.execute(
                job.userId,
                {
                    ...request,
                    workspaceId: job.workspaceId,
                    ...(request.action === 'create'
                        || request.action === 'requestDelete'
                        ? {
                            conversationAssetId: job.conversationAssetId,
                            requestId: invocationRequestId(context),
                        }
                        : {}),
                },
            ),
        )

        if (
            request.action === 'create'
            && result.artifact?.kind === 'document'
        )
            execution.createdAssetIds.add(result.artifact.id)

        return request.kind
            && request.action === 'list'
            ? {
                artifacts: result.artifacts.filter(artifact => artifact.kind === request.kind),
            }
            : result
    },
    readDocument: async (context, documentId) => {
        const { asset } = await standaloneDocument(context, documentId)
        const snapshot = await AssetDocumentService.loadCurrentSnapshot(asset, 'content')

        if (!snapshot)
            throw new Error('WORKSPACE_DOCUMENT_NOT_FOUND')

        return {
            doc: snapshot.doc,
            version: snapshot.version,
        }
    },
    editDocument: async (
        context,
        documentId,
        expectedVersion,
        prepare,
    ) => {
        const {
            asset,
            execution,
            fences,
            job,
            requester,
        } = await standaloneDocument(context, documentId)
        await execution.assertMutationTargets([documentId])
        const {
            organizationId,
            workspaceId,
            conversationAssetId,
            userId,
        } = job
        const role = 'content'
        const requestId = invocationRequestId(context, documentId)
        const holderId = `workspace-document-agent:${requestId}`
        const documentFences = async () => [
            ...await fences(),
            workspaceArtifacts.activeFence(
                workspaceId,
                'document',
                documentId,
            ),
        ]
        const lease = await canvasLeaseTransaction.run(
            documentFences,
            async () => await AssetModel.acquireLease({
                assetId: documentId,
                workspaceId,
                requester,
                holderId,
            }),
        )

        if (!lease)
            throw new Error('LEASE_INVALID')

        if ('error' in lease)
            throw new Error(lease.error)

        const release = AccountRequestContext.prepareCleanup(async () => {
            try {
                await AssetModel.releaseLease({
                    assetId: documentId,
                    workspaceId,
                    leaseId: lease.leaseId,
                    holderId,
                })
            } catch (error) {
                warn('Workspace document agent Asset lease release failed', error)
            }
        })

        try {
            const current = await AssetDocumentService.loadCurrentSnapshot(asset, role)

            if (!current)
                throw new Error('WORKSPACE_DOCUMENT_NOT_FOUND')

            if (current.version !== expectedVersion) {
                const events = await AssetProseMirrorStepTransport.fromSingleton().replay(
                    {
                        organizationId,
                        assetId: documentId,
                        role,
                    },
                    1,
                    10000,
                )
                const existing = events.find(event => event.kind === 'STEP' && event.msgId === requestId)

                if (existing)
                    return {
                        doc: current.doc,
                        version: existing.version,
                    }

                throw new Error('CANVAS_DOCUMENT_VERSION_CONFLICT')
            }

            const prepared = prepare(
                new HeadlessProseMirrorEngine({
                    registry: apiDocumentKinds(),
                    kindId: documentKindForAsset(asset, role),
                    doc: current.doc,
                    version: current.version,
                }),
            )

            if (!prepared)
                return {
                    doc: current.doc,
                    version: current.version,
                }

            await AssetDocumentService.assertValidLiveEdit({
                asset,
                role,
                before: prepared.before,
                after: prepared.after,
                requester,
            })
            const committed = await canvasLeaseTransaction.run(
                documentFences,
                async () => await AssetDocumentService.admitCanvasDocumentStep(
                    {
                        organizationId,
                        assetId: documentId,
                        workspaceId,
                        role,
                        expectedVersion,
                        step: {
                            step: prepared.step,
                            msgId: requestId,
                            clientId: holderId,
                        },
                    },
                    {
                        leaseId: lease.leaseId,
                        holderId,
                        requester,
                    },
                    {
                        conversationAssetId,
                        userId,
                    },
                    execution.documentEffectFence?.(
                        documentId,
                        expectedVersion + 1,
                        requestId,
                    ),
                ),
            )
            await new CanvasDocumentPublication().project(committed.job)

            return {
                doc: prepared.after,
                version: committed.pointer.version,
            }
        } finally {
            await release()
        }
    },
}
