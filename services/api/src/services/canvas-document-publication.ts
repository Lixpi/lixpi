import {
    type Asset,
} from '@lixpi/constants'
import {
    isTransactionConditionalCheckFailure,
    type TransactOperation,
} from '@lixpi/dynamodb-service'
import {
    type AssetDocCoordinate,
    type AssetSubmitStepsPayload,
} from '@lixpi/prosemirror'
import {
    ConversationRepository,
    conversationDueKey,
    conversationDuePartition,
    conversationPartition,
    type ConversationDispatch,
} from '../llm/agent/conversation-repository.ts'
import { ConversationDispatcher } from '../llm/agent/conversation-dispatcher.ts'
import { getAssetRecord } from '../models/asset.ts'
import { AssetProseMirrorStepTransport } from '../prosemirror/asset-prosemirror-step-transport.ts'

export type CanvasDocumentRole = 'content' | 'capabilityArtifact'

export type CanvasDocumentEdit = Pick<AssetSubmitStepsPayload, 'organizationId' | 'assetId' | 'workspaceId' | 'expectedVersion'> & {
    role: CanvasDocumentRole
    step: AssetSubmitStepsPayload['steps'][number]
}

type EditRecord = {
    jobId: string
    edit: CanvasDocumentEdit
    priorStreamSequence: number
}

const editKey = (jobId: string): string => `CANVAS_DOCUMENT_EDIT#${jobId}`
const documentPartition = (coordinate: AssetDocCoordinate): string =>
    `CANVAS_DOCUMENT#${encodeURIComponent(coordinate.organizationId)}#${encodeURIComponent(coordinate.assetId)}#${coordinate.role}`

type PublicationPorts = {
    transport: () => Pick<AssetProseMirrorStepTransport, 'getCurrentSubjectState' | 'submitSteps' | 'replay'>
    asset: (assetId: string) => Promise<Asset | undefined>
    schedule: (dueAt: number) => void
    now: () => number
}

const defaultPorts: PublicationPorts = {
    transport: AssetProseMirrorStepTransport.fromSingleton,
    asset: async assetId => await getAssetRecord(assetId),
    schedule: dueAt => ConversationDispatcher.scheduled(dueAt),
    now: Date.now,
}

export class CanvasDocumentPublication {
    constructor(
        private readonly repository = new ConversationRepository(),
        private readonly ports: PublicationPorts = defaultPorts,
    ) {}

    hasPending = async (coordinate: AssetDocCoordinate): Promise<boolean> => Boolean(
        await this.repository.read(
            documentPartition(coordinate),
            'PENDING',
        ),
    )

    async admit(
        edit: CanvasDocumentEdit,
        source: Pick<ConversationDispatch, 'conversationAssetId' | 'userId'>,
        priorStreamSequence: number,
        operations: TransactOperation[],
    ): Promise<ConversationDispatch> {
        if (
            edit.role !== 'content'
            && edit.role !== 'capabilityArtifact'
        )
            throw new Error('CANVAS_DOCUMENT_ROLE_UNAVAILABLE')

        const job: ConversationDispatch = {
            ...source,
            organizationId: edit.organizationId,
            workspaceId: edit.workspaceId,
            jobId: `canvas-document-${edit.step.msgId}`,
            purpose: 'canvas-document-publication',
            turnId: '',
            dueAt: this.ports.now(),
        }
        const pk = conversationPartition(job.organizationId, job.conversationAssetId)
        const accepted: EditRecord = {
            jobId: job.jobId,
            edit,
            priorStreamSequence,
        }
        await this.repository.commit([
            ...operations,
            this.repository.put(
                documentPartition(edit),
                'PENDING',
                { jobId: job.jobId },
            ),
            this.repository.put(
                pk,
                editKey(job.jobId),
                accepted,
            ),
            this.repository.put(
                pk,
                `DISPATCH#${job.jobId}`,
                job,
            ),
            this.repository.put(
                conversationDuePartition(job.conversationAssetId),
                conversationDueKey(job),
                job,
            ),
        ])
        this.ports.schedule(job.dueAt)

        return job
    }

    async project(job: ConversationDispatch): Promise<void> {
        const pk = conversationPartition(job.organizationId, job.conversationAssetId)
        const accepted = await this.repository.read<EditRecord>(
            pk,
            editKey(job.jobId),
        )

        if (!accepted)
            return

        const { edit } = accepted

        if (
            accepted.jobId !== job.jobId
            || edit.organizationId !== job.organizationId
            || edit.workspaceId !== job.workspaceId
            || (edit.role !== 'content' && edit.role !== 'capabilityArtifact')
        )
            throw new Error('CANVAS_DOCUMENT_PUBLICATION_SCOPE_INVALID')

        const asset = await this.ports.asset(edit.assetId)
        const document = asset?.documents[edit.role]

        if (
            asset
            && asset.organizationId === edit.organizationId
            && document
            && !['deleting', 'deleted'].includes(asset.states?.lifecycle)
        ) {
            if (document.version <= edit.expectedVersion)
                throw new Error('CANVAS_DOCUMENT_ADMISSION_MISSING')

            const transport = this.ports.transport()
            const head = await transport.getCurrentSubjectState(edit)

            if (
                head.streamSequence
                && head.documentVersion < edit.expectedVersion
            )
                throw new Error('CANVAS_DOCUMENT_PUBLICATION_OUT_OF_ORDER')

            const published = await transport.submitSteps({
                ...edit,
                baseVersion: edit.expectedVersion,
                steps: [edit.step],
            })

            if (published.status !== 'ACCEPTED') {
                const events = await transport.replay(
                    edit,
                    accepted.priorStreamSequence + 1,
                    100,
                )

                if (!events.some(event => event.kind === 'STEP' && event.version === edit.expectedVersion + 1 && event.msgId === edit.step.msgId))
                    throw new Error('CANVAS_DOCUMENT_PUBLICATION_CONFLICT')
            }
        }

        const pending = this.repository.remove(
            documentPartition(edit),
            'PENDING',
        )
        pending.conditionExpression = '#jobId = :jobId'
        pending.expressionAttributeNames = { '#jobId': 'jobId' }
        pending.expressionAttributeValues = { ':jobId': job.jobId }

        try {
            await this.repository.commit([pending, this.repository.remove(
                pk,
                editKey(job.jobId),
            )])
        } catch (error) {
            if (
                !isTransactionConditionalCheckFailure(error)
                || (await this.repository.read(
                    pk,
                    editKey(job.jobId),
                ))
            )
                throw error
        }
    }
}
