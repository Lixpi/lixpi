import * as aws from '@pulumi/aws'
import * as pulumi from '@pulumi/pulumi'
import {
    readNativeGraphWorkerEnrollments,
    type NativeGraphWorkerEnrollment,
} from '@lixpi/constants'
import { LOG_RETENTION_DAYS } from '../constants/logging.ts'

type WorkerConfig = NativeGraphWorkerEnrollment & {
    cpu: number
    memory: number
    natsSeedSecretArn: string
}

export const getNativeGraphWorkerConfig = (
    raw: string | undefined,
    serializedEnrollments: string | undefined,
): WorkerConfig[] => {
    if (!raw)
        return []

    const entries: unknown = JSON.parse(raw)
    const enrollments = readNativeGraphWorkerEnrollments(serializedEnrollments)

    if (
        !Array.isArray(entries)
        || entries.length !== enrollments.length
    )
        throw new Error('Hosted native graph workers need one task configuration for each NATS graph worker enrollment')

    const ids = new Set<string>()
    const secrets = new Set<string>()

    return entries.map((entry: Partial<WorkerConfig> | null) => {
        const enrollment = enrollments.find(candidate => candidate.instanceId === entry?.instanceId)

        if (
            !entry
            || !enrollment
            || ids.has(enrollment.instanceId)
            || ![entry.cpu, entry.memory].every(value => Number.isSafeInteger(value) && value! > 0)
            || typeof entry.natsSeedSecretArn !== 'string'
            || !/^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:\d{12}:secret:[A-Za-z0-9/_+=.@-]+$/u.test(entry.natsSeedSecretArn)
            || secrets.has(entry.natsSeedSecretArn)
        )
            throw new Error('Each hosted graph worker requires its enrolled instance ID, positive CPU and memory, and a unique Secrets Manager ARN')

        ids.add(enrollment.instanceId)
        secrets.add(entry.natsSeedSecretArn)

        return {
            ...enrollment,
            cpu: entry.cpu!,
            memory: entry.memory!,
            natsSeedSecretArn: entry.natsSeedSecretArn,
        }
    })
}

const trust = JSON.stringify({
    Version: '2012-10-17',
    Statement: [{
        Effect: 'Allow',
        Principal: { Service: 'ecs-tasks.amazonaws.com' },
        Action: 'sts:AssumeRole',
    }],
})

export const createNativeGraphWorker = ({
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
    const executionRole = new aws.iam.Role(`${name}-execution-role`, { assumeRolePolicy: trust })
    const partition = aws.getPartitionOutput({}).partition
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
    const network = new aws.ec2.SecurityGroup(
        `${name}-network`,
        {
            description: 'Native graph worker outbound access',
            vpcId: vpc.id,
            ingress: [],
            egress: [{
                protocol: 'tcp',
                fromPort: natsPort,
                toPort: natsPort,
                cidrBlocks: [vpc.cidrBlock],
            }, {
                // ECS needs HTTPS for image pulls, log delivery and the injected seed.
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
            containerDefinitions: pulumi.all([image, natsUrl, logs.name]).apply(
                ([imageRef, servers, logGroup]) => JSON.stringify([{
                    name,
                    image: imageRef,
                    essential: true,
                    user: 'node',
                    readonlyRootFilesystem: true,
                    command: ['node', '--experimental-transform-types', 'src/native-graph-worker.ts'],
                    environment: [
                        {
                            name: 'NATS_SERVERS',
                            value: servers,
                        },
                        {
                            name: 'NATS_GRAPH_WORKER_INSTANCE_ID',
                            value: config.instanceId,
                        },
                        {
                            name: 'NATS_GRAPH_WORKER_PUBLIC_KEY',
                            value: config.publicKey,
                        },
                    ],
                    secrets: [{
                        name: 'NATS_GRAPH_WORKER_NKEY_SEED',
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
        { dependsOn: [pullPolicy, seedPolicy] },
    )

    return new aws.ecs.Service(
        `${name}-service`,
        {
            cluster,
            taskDefinition: task.arn,
            // One subscriber per identity. Replacements stop the old task first.
            desiredCount: 1,
            deploymentMinimumHealthyPercent: 0,
            deploymentMaximumPercent: 100,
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
