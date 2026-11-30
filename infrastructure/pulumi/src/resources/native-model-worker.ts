import * as aws from '@pulumi/aws'
import * as pulumi from '@pulumi/pulumi'
import { LOG_RETENTION_DAYS } from '../constants/logging.ts'

type WorkerConfig = {
    cpu: number
    memory: number
    desiredCount: number
    concurrency: number
    natsSeedSecretArn: string
}

export const getNativeModelWorkerConfig = (raw: string | undefined): WorkerConfig | undefined => {
    if (!raw)
        return undefined

    const config = JSON.parse(raw) as Partial<WorkerConfig> | null

    if (
        !config
        || ![config.cpu, config.memory, config.desiredCount, config.concurrency].every(value => Number.isSafeInteger(value) && value! > 0)
        || typeof config.natsSeedSecretArn !== 'string'
        || !/^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:\d{12}:secret:[A-Za-z0-9/_+=.@-]+$/.test(config.natsSeedSecretArn)
    )
        throw new Error('Native model worker requires positive cpu, memory, desiredCount and concurrency, and a Secrets Manager ARN')

    return config as WorkerConfig
}

const trust = JSON.stringify({
    Version: '2012-10-17',
    Statement: [{
        Effect: 'Allow',
        Principal: { Service: 'ecs-tasks.amazonaws.com' },
        Action: 'sts:AssumeRole',
    }],
})

export const createNativeModelWorker = ({
    name,
    config,
    vpc,
    privateSubnets,
    cluster,
    image,
    natsUrl,
    natsPort,
}: {
    name: string
    config: WorkerConfig
    vpc: aws.ec2.Vpc
    privateSubnets: aws.ec2.Subnet[]
    cluster: pulumi.Input<string>
    image: pulumi.Input<string>
    natsUrl: pulumi.Input<string>
    natsPort: number
}) => {
    const identity = aws.getCallerIdentityOutput({})
    const partition = aws.getPartitionOutput({}).partition
    const taskRole = new aws.iam.Role(`${name}-task-role`, { assumeRolePolicy: trust })
    const executionRole = new aws.iam.Role(`${name}-execution-role`, { assumeRolePolicy: trust })
    const pullPolicy = new aws.iam.RolePolicyAttachment(
        `${name}-pull`,
        {
            role: executionRole.name,
            policyArn: pulumi.interpolate`arn:${partition}:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy`,
        },
    )
    const seedPolicy = new aws.iam.RolePolicy(
        `${name}-seed`,
        {
            role: executionRole.name,
            policy: JSON.stringify({
                Version: '2012-10-17',
                Statement: [{
                    Effect: 'Allow',
                    Action: 'secretsmanager:GetSecretValue',
                    Resource: config.natsSeedSecretArn,
                }],
            }),
        },
    )
    const invokePolicy = new aws.iam.RolePolicy(
        `${name}-bedrock`,
        {
            role: taskRole.name,
            policy: pulumi.all([partition, identity.accountId]).apply(
                ([arnPartition, accountId]) => JSON.stringify({
                    Version: '2012-10-17',
                    Statement: [{
                        Effect: 'Allow',
                        Action: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
                        Resource: [
                            `arn:${arnPartition}:bedrock:*::foundation-model/anthropic.claude*`,
                            `arn:${arnPartition}:bedrock:*:${accountId}:inference-profile/*anthropic.claude*`,
                        ],
                    }],
                }),
            ),
        },
    )
    const network = new aws.ec2.SecurityGroup(
        `${name}-network`,
        {
            description: 'Native-model worker outbound access',
            vpcId: vpc.id,
            ingress: [],
            egress: [{
                protocol: 'tcp',
                fromPort: natsPort,
                toPort: natsPort,
                cidrBlocks: [vpc.cidrBlock],
            }, {
                protocol: 'tcp',
                fromPort: 443,
                toPort: 443,
                cidrBlocks: ['0.0.0.0/0'],
            }],
        },
    )
    const logs = new aws.cloudwatch.LogGroup(
        `${name}-logs`,
        {
            name: `/aws/ecs/${name}`,
            retentionInDays: LOG_RETENTION_DAYS,
        },
    )
    const task = new aws.ecs.TaskDefinition(
        `${name}-task`,
        {
            family: name,
            cpu: String(config.cpu),
            memory: String(config.memory),
            networkMode: 'awsvpc',
            requiresCompatibilities: ['FARGATE'],
            executionRoleArn: executionRole.arn,
            taskRoleArn: taskRole.arn,
            containerDefinitions: pulumi.all([image, natsUrl, logs.name]).apply(
                ([imageRef, servers, logGroup]) => JSON.stringify([{
                    name,
                    image: imageRef,
                    essential: true,
                    user: 'node',
                    readonlyRootFilesystem: true,
                    command: ['node', '--experimental-transform-types', 'src/native-model-worker.ts'],
                    environment: [
                        {
                            name: 'NATS_SERVERS',
                            value: servers,
                        },
                        {
                            name: 'AWS_REGION',
                            value: aws.config.region,
                        },
                        {
                            name: 'AGENT_NATIVE_WORKER_CONCURRENCY',
                            value: String(config.concurrency),
                        },
                    ],
                    secrets: [{
                        name: 'NATS_AGENT_WORKER_NKEY_SEED',
                        valueFrom: config.natsSeedSecretArn,
                    }],
                    logConfiguration: {
                        logDriver: 'awslogs',
                        options: {
                            'awslogs-group': logGroup,
                            'awslogs-region': aws.config.region,
                            'awslogs-stream-prefix': 'ecs',
                        },
                    },
                }]),
            ),
        },
        { dependsOn: [pullPolicy, seedPolicy, invokePolicy] },
    )

    return new aws.ecs.Service(
        `${name}-service`,
        {
            cluster,
            taskDefinition: task.arn,
            desiredCount: config.desiredCount,
            launchType: 'FARGATE',
            networkConfiguration: {
                subnets: privateSubnets.map(subnet => subnet.id),
                securityGroups: [network.id],
                assignPublicIp: false,
            },
            deploymentCircuitBreaker: {
                enable: true,
                rollback: true,
            },
        },
    )
}
