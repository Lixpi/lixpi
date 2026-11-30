import * as pulumi from '@pulumi/pulumi'
import {
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import {
    createNativeModelWorker,
    getNativeModelWorkerConfig,
} from './native-model-worker.ts'

vi.mock('../constants/logging.ts', () => ({ LOG_RETENTION_DAYS: 7 }))

const config = {
    cpu: 256,
    memory: 512,
    desiredCount: 2,
    concurrency: 3,
    natsSeedSecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:worker-key',
}

describe('native model worker deployment', () => {
    it('requires explicit capacity and a dedicated secret ARN to opt in', () => {
        expect(getNativeModelWorkerConfig(undefined)).toBeUndefined()
        expect(getNativeModelWorkerConfig(JSON.stringify(config))).toEqual(config)
        expect(() => getNativeModelWorkerConfig(JSON.stringify({
            ...config,
            concurrency: 0,
        }))).toThrow('positive')
        expect(() => getNativeModelWorkerConfig(JSON.stringify({
            ...config,
            natsSeedSecretArn: '*',
        }))).toThrow('Secrets Manager ARN')
    })

    it('gives private tasks only Claude invocation and gives the execution role the worker seed', async () => {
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
            call: args => args.token === 'aws:index/getCallerIdentity:getCallerIdentity'
                ? { accountId: '123456789012' }
                : { partition: 'aws' },
        }, 'test', 'sandbox', false)
        const aws = await import('@pulumi/aws')
        const vpc = new aws.ec2.Vpc('worker-vpc', { cidrBlock: '10.0.0.0/16' })
        const privateSubnet = new aws.ec2.Subnet('worker-subnet', {
            vpcId: vpc.id,
            cidrBlock: '10.0.1.0/24',
        })
        const service = createNativeModelWorker({
            name: 'worker',
            config,
            vpc,
            privateSubnets: [privateSubnet],
            cluster: 'application-cluster',
            image: `example.test/api@sha256:${  '1'.repeat(64)}`,
            natsUrl: 'nats://internal.test:4222',
            natsPort: 4222,
        })
        await new Promise<void>(resolve => void service.id.apply(() => resolve()))

        const task = resources.get('worker-task')!.inputs
        expect(task.executionRoleArn).toBe('arn:test:worker-execution-role')
        expect(task.taskRoleArn).toBe('arn:test:worker-task-role')
        const [container] = JSON.parse(task.containerDefinitions)
        expect(container).toMatchObject({
            user: 'node',
            readonlyRootFilesystem: true,
            command: ['node', '--experimental-transform-types', 'src/native-model-worker.ts'],
            secrets: [{
                name: 'NATS_AGENT_WORKER_NKEY_SEED',
                valueFrom: config.natsSeedSecretArn,
            }],
        })
        expect(container.environment.map(({ name }: { name: string }) => name)).toEqual([
            'NATS_SERVERS',
            'AWS_REGION',
            'AGENT_NATIVE_WORKER_CONCURRENCY',
        ])
        expect(container.portMappings).toBeUndefined()
        expect(resources.get('worker-service')!.inputs.networkConfiguration).toMatchObject({
            assignPublicIp: false,
            subnets: ['worker-subnet'],
        })
        const seed = resources.get('worker-seed')!.inputs
        expect(seed.role).toBe('worker-execution-role')
        expect(JSON.parse(seed.policy).Statement).toEqual([{
            Effect: 'Allow',
            Action: 'secretsmanager:GetSecretValue',
            Resource: config.natsSeedSecretArn,
        }])
        const bedrock = resources.get('worker-bedrock')!.inputs
        expect(bedrock.role).toBe('worker-task-role')
        expect(JSON.parse(bedrock.policy).Statement).toEqual([{
            Effect: 'Allow',
            Action: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
            Resource: [
                'arn:aws:bedrock:*::foundation-model/anthropic.claude*',
                'arn:aws:bedrock:*:123456789012:inference-profile/*anthropic.claude*',
            ],
        }])
    })
})
