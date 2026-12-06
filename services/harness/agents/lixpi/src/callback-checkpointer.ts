import {
    type RunnableConfig,
} from '@langchain/core/runnables'
import {
    BaseCheckpointSaver,
    type ChannelVersions,
    type Checkpoint,
    type CheckpointListOptions,
    type CheckpointMetadata,
    type CheckpointTuple,
    type PendingWrite,
} from '@langchain/langgraph-checkpoint'
import {
    scopedCheckpointConfig,
    type AgentGraphCall,
} from './wire.ts'

// Saves one thread through the application authority. The runner keeps no
// durable copy of a conversation.
export class CallbackCheckpointer extends BaseCheckpointSaver {
    constructor(
        private readonly threadId: string,
        private readonly call: AgentGraphCall,
    ) {
        super()
    }

    override async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
        return await this.call({
            operation: 'checkpoint-read',
            config: scopedCheckpointConfig(this.threadId, config),
        })
    }

    override async *list(
        config: RunnableConfig,
        options?: CheckpointListOptions,
    ): AsyncGenerator<CheckpointTuple> {
        yield* await this.call<CheckpointTuple[]>({
            operation: 'checkpoint-list',
            config: scopedCheckpointConfig(this.threadId, config),
            ...(options && { options: {
                ...options,
                ...(options.before && { before: scopedCheckpointConfig(this.threadId, options.before) }),
            } }),
        })
    }

    override async put(
        config: RunnableConfig,
        checkpoint: Checkpoint,
        metadata: CheckpointMetadata,
        versions: ChannelVersions,
    ): Promise<RunnableConfig> {
        return await this.call({
            operation: 'checkpoint-put',
            config: scopedCheckpointConfig(this.threadId, config),
            checkpoint,
            metadata,
            versions,
        })
    }

    override async putWrites(
        config: RunnableConfig,
        writes: PendingWrite[],
        taskId: string,
    ): Promise<void> {
        await this.call({
            operation: 'checkpoint-writes',
            config: scopedCheckpointConfig(this.threadId, config),
            writes,
            taskId,
        })
    }

    override async deleteThread(): Promise<void> {
        throw new Error('AGENT_CHECKPOINT_THREAD_ACCESS_DENIED')
    }
}
