import {
    type ConversationEventPayloads,
    type ConversationTask,
} from '@lixpi/constants'

export const isCorrectedAttempt = (
    task: ConversationTask | undefined,
    attemptId: string,
): task is ConversationTask & { correction: NonNullable<ConversationTask['correction']> } => task?.correction?.predecessorAttemptId === attemptId

export const resumeCorrectedTask = (
    task: ConversationTask,
    now: number,
): ConversationTask => {
    const {
        currentAttemptId: _previousAttempt,
        reportSeq: _previousReport,
        ...saved
    } = task

    return {
        ...saved,
        state: 'accepted',
        updatedAt: now,
    }
}

export const correctionEvent = (
    task: ConversationTask & { correction: NonNullable<ConversationTask['correction']> },
    state: ConversationEventPayloads['session.task.correction']['state'],
) => ({
    type: 'session.task.correction' as const,
    payload: {
        taskId: task.taskId,
        participantId: task.assigneeParticipantId,
        commandId: task.correction.commandId,
        ...(task.correction.predecessorAttemptId ? { predecessorAttemptId: task.correction.predecessorAttemptId } : {}),
        ...(task.correction.requestedByParticipantId ? { requestedByParticipantId: task.correction.requestedByParticipantId } : {}),
        state,
    },
})

export const correctedTaskDelivery = (
    task: ConversationTask & { correction: NonNullable<ConversationTask['correction']> },
    attemptId: string,
) => ({
    kind: 'deliver-task' as const,
    participantId: task.assigneeParticipantId,
    taskId: task.taskId,
    commandId: task.correction.commandId,
    predecessorAttemptId: attemptId,
    recoveryOrigin: 'task-correction' as const,
})
