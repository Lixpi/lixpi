import {
    type ConversationEvent,
    type ConversationTask,
    type ConversationTaskReport,
} from '@lixpi/constants'
import { isTransactionConditionalCheckFailure } from '@lixpi/dynamodb-service'
import {
    conversationSequenceKey,
    conversationSessionKeys,
    isConversationGenerationOpen,
    type ConversationMeta,
    type ConversationRepository,
} from './conversation-repository.ts'

type WorkflowInputs = {
    reports: {
        taskId: string
        reportSeq: number
    }[]
}

const inputKey = (
    generation: number,
    taskId: string,
): string => `WORKFLOW_INPUTS#${generation}#${taskId}`

export const readWorkflowInputs = async (
    repository: ConversationRepository,
    pk: string,
    generation: number,
    taskId: string,
): Promise<WorkflowInputs | undefined> => {
    const pin = await repository.read<WorkflowInputs | {
        firstEventSeq: number
        eventCount: number
    }>(
        pk,
        inputKey(generation, taskId),
    )

    if (
        !pin
        || 'reports' in pin
    )
        return pin

    const task = await repository.read<ConversationTask>(
        pk,
        conversationSessionKeys.task(taskId),
    )

    if (
        task?.sessionGeneration !== generation
        || !task.requiredReportTaskIds
    )
        return undefined

    const sequences: number[] = []

    for (let index = 0; index < pin.eventCount; index++) {
        const event = await repository.read<ConversationEvent>(pk, `EVENT#${conversationSequenceKey(pin.firstEventSeq + index)}`)

        if (
            event?.type !== 'session.workflow.inputs-ready'
            || event.payload.taskId !== taskId
            || !event.payload.reportSeqs
        )
            throw new Error('CONVERSATION_WORKFLOW_INPUT_UNAVAILABLE')

        sequences.push(...event.payload.reportSeqs)
    }

    if (sequences.length !== task.requiredReportTaskIds.length)
        throw new Error('CONVERSATION_WORKFLOW_INPUT_UNAVAILABLE')

    return { reports: task.requiredReportTaskIds.map(
        (id, index) => ({
            taskId: id,
            reportSeq: sequences[index]!,
        }),
    ) }
}

export type WorkflowReportContext = {
    reports: {
        taskId: string
        reportSeq: number
        summary: string
    }[]
    hasMore: boolean
}

export const workflowReportContents = async (
    repository: ConversationRepository,
    pk: string,
    generation: number,
    taskId: string,
): Promise<WorkflowReportContext> => {
    const inputs = await readWorkflowInputs(
        repository,
        pk,
        generation,
        taskId,
    )
    const result: WorkflowReportContext = {
        reports: [],
        hasMore: false,
    }
    let bytes = 0

    for (const input of inputs?.reports ?? []) {
        const report = await repository.read<ConversationTaskReport>(
            pk,
            conversationSessionKeys.report(input.reportSeq),
        )

        if (
            !report
            || report.taskId !== input.taskId
            || report.reportSeq !== input.reportSeq
        )
            throw new Error('CONVERSATION_WORKFLOW_INPUT_UNAVAILABLE')

        const entry = {
            ...input,
            summary: report.summary,
        }
        bytes += Buffer.byteLength(
            JSON.stringify(entry),
        )

        // Bound the initial context on the NATS and provider paths. The writer
        // can page all pinned references and read every complete report.
        if (bytes > 48 * 1024) {
            result.hasMore = true

            break
        }

        result.reports.push(entry)
    }

    return result
}

// A report is immutable. Pin the first complete set so retries and replacement
// writers see the same inputs even if an upstream task gets a later report.
export const workflowInputsReady = async (
    repository: ConversationRepository,
    pk: string,
    task: ConversationTask,
    release?: {
        now: number
        publish?: (event: ConversationEvent) => Promise<void>
    },
): Promise<boolean> => {
    if (!task.requiredReportTaskIds?.length)
        return true

    if (await repository.read(
        pk,
        inputKey(task.sessionGeneration, task.taskId),
    ))
        return true

    const reports: WorkflowInputs['reports'] = []

    for (const taskId of task.requiredReportTaskIds) {
        const input = await repository.read<ConversationTask>(
            pk,
            conversationSessionKeys.task(taskId),
        )

        if (
            input?.sessionGeneration !== task.sessionGeneration
            || input.reportSeq === undefined
        )
            return false

        reports.push({
            taskId,
            reportSeq: input.reportSeq,
        })
    }

    if (!release)
        return true

    const meta = await repository.read<ConversationMeta>(pk, 'META')

    if (
        !meta
        || !isConversationGenerationOpen(meta, task.sessionGeneration)
    )
        return false

    // Store only sequence numbers in bounded event rows. The task already
    // holds the corresponding immutable, ordered list of prerequisite IDs.
    const events: ConversationEvent[] = []
    const sequencesPerEvent = 4096

    for (let offset = 0; offset < reports.length; offset += sequencesPerEvent)
        events.push({
            protocolVersion: 1,
            workspaceId: meta.workspaceId,
            conversationAssetId: meta.conversationAssetId,
            epoch: meta.epoch,
            turnId: null,
            runId: null,
            eventSeq: meta.eventSeq + events.length + 1,
            createdAt: release.now,
            type: 'session.workflow.inputs-ready',
            payload: {
                taskId: task.taskId,
                reportSeqs: reports.slice(offset, offset + sequencesPerEvent).map(report => report.reportSeq),
            },
        })

    try {
        await repository.commit([
            repository.put(
                pk,
                inputKey(task.sessionGeneration, task.taskId),
                {
                    firstEventSeq: meta.eventSeq + 1,
                    eventCount: events.length,
                },
            ),
            ...events.map(
                event => repository.put(
                    pk,
                    `EVENT#${  conversationSequenceKey(event.eventSeq)}`,
                    event,
                ),
            ),
            repository.put(
                pk,
                'META',
                {
                    ...meta,
                    revision: meta.revision + 1,
                    eventSeq: meta.eventSeq + events.length,
                    updatedAt: release.now,
                } satisfies ConversationMeta,
                meta.revision,
            ),
        ])
    } catch (error) {
        if (!isTransactionConditionalCheckFailure(error))
            throw error

        return Boolean(await readWorkflowInputs(
            repository,
            pk,
            task.sessionGeneration,
            task.taskId,
        ))
    }

    for (const event of events)
        await release.publish?.(event)

    return true
}
