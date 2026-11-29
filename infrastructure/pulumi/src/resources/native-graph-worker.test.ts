import * as pulumi from '@pulumi/pulumi'
import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    createNativeGraphWorker,
    getNativeGraphWorkerConfig,
} from './native-graph-worker.ts'

vi.mock('../constants/logging.ts', () => ({ LOG_RETENTION_DAYS: 7 }))

const worker = {
    instanceId: 'graph-1',
    publicKey: `U${'A'.repeat(55)}`,
}
const config = {
    instanceId: worker.instanceId,
    cpu: 256,
    memory: 512,
    natsSeedSecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:graph-1-seed',
}

describe('hosted graph worker deployment', () => {
    it('matches every hosted slot to one enrolled ID and a unique private seed', () => {
        expect(getNativeGraphWorkerConfig(undefined, undefined)).toEqual([])
        expect(getNativeGraphWorkerConfig(JSON.stringify([config]), JSON.stringify([worker]))).toEqual([{
            ...worker,
            ...config,
        }])
        expect(() => getNativeGraphWorkerConfig(JSON.stringify([config]), '[]')).toThrow('each NATS graph worker enrollment')
        expect(() => getNativeGraphWorkerConfig(JSON.stringify([config, {
            ...config,
            instanceId: 'graph-2',
        }]), JSON.stringify([
            worker,
            {
                instanceId: 'graph-2',
                publicKey: `U${'B'.repeat(55)}`,
            },
        ]))).toThrow('unique Secrets Manager ARN')
    })

    it('places one private task per identity with only its NATS key', async () => {
        const resources = new Map<string, pulumi.runtime.MockResourceArgs>()
        pulumi.runtime.setMocks({
            newResource: args => {
                resources.set(args.name, args)

                return {
                    id: args.name,
                    state: {
                        ...args.inputs,
                        arn: `arn:test:${args.name}`,
                        name: args.name,
                    },
                }
            },
            call: () => ({ partition: 'aws' }),
        }, 'test', 'sandbox', false)
        const aws = await import('@pulumi/aws')
        const vpc = new aws.ec2.Vpc('graph-worker-vpc', { cidrBlock: '10.0.0.0/16' })
        const subnet = new aws.ec2.Subnet('graph-worker-subnet', {
            vpcId: vpc.id,
            cidrBlock: '10.0.1.0/24',
        })
        const service = createNativeGraphWorker({
            name: 'graph-worker',
            config: {
                ...worker,
                ...config,
            },
            vpc,
            privateSubnets: [subnet],
            cluster: 'cluster',
            image: 'image',
            natsUrl: 'nats://internal.test:4222',
            natsPort: 4222,
        })
        await new Promise<void>(resolve => void service.id.apply(() => resolve()))
        const task = resources.get('graph-worker-task')!.inputs
        const [container] = JSON.parse(task.containerDefinitions)

        expect(task.taskRoleArn).toBeUndefined()
        expect(task.executionRoleArn).toBe('arn:test:graph-worker-execution-role')
        expect(container).toMatchObject({
            user: 'node',
            readonlyRootFilesystem: true,
            command: ['node', '--experimental-transform-types', 'src/native-graph-worker.ts'],
            environment: [
                {
                    name: 'NATS_SERVERS',
                    value: 'nats://internal.test:4222',
                },
                {
                    name: 'NATS_GRAPH_WORKER_INSTANCE_ID',
                    value: worker.instanceId,
                },
                {
                    name: 'NATS_GRAPH_WORKER_PUBLIC_KEY',
                    value: worker.publicKey,
                },
            ],
            secrets: [{
                name: 'NATS_GRAPH_WORKER_NKEY_SEED',
                valueFrom: config.natsSeedSecretArn,
            }],
        })
        expect(container.portMappings).toBeUndefined()
        expect(JSON.parse(resources.get('graph-worker-seed')!.inputs.policy).Statement).toEqual([{
            Effect: 'Allow',
            Action: 'secretsmanager:GetSecretValue',
            Resource: config.natsSeedSecretArn,
        }])
        expect(resources.get('graph-worker-service')!.inputs).toMatchObject({
            desiredCount: 1,
            deploymentMinimumHealthyPercent: 0,
            deploymentMaximumPercent: 100,
            networkConfiguration: { assignPublicIp: false },
        })
    })
})
