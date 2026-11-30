import { readFileSync } from 'node:fs'
import * as aws from '@pulumi/aws'
import * as pulumi from '@pulumi/pulumi'
import { LOG_RETENTION_DAYS } from '../constants/logging.ts'
import {
    AGENT_RUNNER_METRIC_NAMESPACE,
    HOSTED_RUNNER_SANDBOX_NETWORK,
    type HostedAgentRunnerConfig,
} from './hosted-agent-runner-config.ts'

type HostedAgentRunnerArgs = {
    name: string
    config: HostedAgentRunnerConfig
    vpc: aws.ec2.Vpc
    privateSubnets: aws.ec2.Subnet[]
    natsUrl: pulumi.Input<string>
}

const userDataScript = readFileSync(
    new URL('./hosted-agent-runner-bootstrap.sh', import.meta.url),
    'utf8',
)

const runnerRuntimeDir = '/run/lixpi-agent-runner'
const runnerStateDir = '/var/lib/lixpi-agent-runner/state'
const dockerSocket = '/var/run/docker.sock'
const drainHook = 'drain-agent-runner'

const shellString = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

const getReservedMemory = (
    config: HostedAgentRunnerConfig,
    instance: aws.ec2.GetInstanceTypeResult,
): number => {
    const reservedMemory = config.hostMemoryHeadroomMiB + Math.ceil((config.sandbox.limits.memoryBytes * config.sandbox.capacity) / (1024 * 1024))
    const requiredCpuUnits = config.hostCpuHeadroomUnits + Math.ceil(config.sandbox.limits.cpus * config.sandbox.capacity * 1024) + config.runnerCpuUnits

    if (
        !instance.supportedArchitectures.includes('x86_64')
        || instance.memorySize < reservedMemory + config.runnerMemoryMiB
        || instance.defaultVcpus * 1024 < requiredCpuUnits
    )
        throw new Error('Hosted agent runner instance cannot fit the runner, sandbox slots and host headroom')

    return reservedMemory
}

export const createHostedAgentRunner = async ({
    name,
    config,
    vpc,
    privateSubnets,
    natsUrl,
}: HostedAgentRunnerArgs) => {
    const region = aws.config.region

    if (
        !region
        || privateSubnets.length === 0
    )
        throw new Error('Hosted agent runners require a configured AWS region and private subnets')

    const [instance, ami, identity, partition] = await Promise.all([
        aws.ec2.getInstanceType({ instanceType: config.instanceType }),
        aws.ec2.getAmi({
            filters: [{
                name: 'image-id',
                values: [config.amiId],
            }],
        }),
        aws.getCallerIdentity(),
        aws.getPartition(),
    ])
    const reservedMemory = getReservedMemory(config, instance)

    if (
        ami.architecture !== 'x86_64'
        || !ami.rootDeviceName
    )
        throw new Error('Hosted agent runners require an x86_64 ECS-optimized AL2023 AMI with an EBS root device')

    const tags = {
        Name: name,
        ManagedBy: 'pulumi',
        Workload: 'AgentRunner',
    }
    const cluster = new aws.ecs.Cluster(
        name,
        {
            name,
            tags,
        },
    )
    const instanceRole = new aws.iam.Role(
        `${name  }-instance`,
        {
            assumeRolePolicy: JSON.stringify({
                Version: '2012-10-17',
                Statement: [{
                    Action: 'sts:AssumeRole',
                    Effect: 'Allow',
                    Principal: { Service: 'ec2.amazonaws.com' },
                }],
            }),
            tags,
        },
    )
    const ecsInstancePolicy = new aws.iam.RolePolicyAttachment(
        `${name  }-ecs-instance`,
        {
            role: instanceRole.name,
            policyArn: `arn:${  partition.partition  }:iam::aws:policy/service-role/AmazonEC2ContainerServiceforEC2Role`,
        },
    )
    const serviceArnPrefix = `arn:${partition.partition}`
    const resourceArnScope = `:${region}:${identity.accountId}:`
    const hostPolicy = new aws.iam.RolePolicy(
        `${name  }-host`,
        {
            role: instanceRole.name,
            policy: JSON.stringify({
                Version: '2012-10-17',
                Statement: [
                    {
                        Effect: 'Allow',
                        Action: 'secretsmanager:GetSecretValue',
                        Resource: `${serviceArnPrefix  }:secretsmanager${  resourceArnScope  }secret:${  name  }/nats/i-*`,
                        Condition: {
                            StringEquals: { 'aws:ResourceTag/LixpiRunnerInstanceArn': '$' + '{ec2:SourceInstanceARN}' },
                        },
                    },
                    {
                        Effect: 'Allow',
                        Action: 'autoscaling:CompleteLifecycleAction',
                        Resource: `${serviceArnPrefix  }:autoscaling${  resourceArnScope  }autoScalingGroup:*:autoScalingGroupName/${  name}`,
                    },
                    {
                        Effect: 'Allow',
                        Action: 'cloudwatch:PutMetricData',
                        Resource: '*',
                        Condition: { StringEquals: { 'cloudwatch:namespace': AGENT_RUNNER_METRIC_NAMESPACE } },
                    },
                ],
            }),
        },
    )
    const instanceProfile = new aws.iam.InstanceProfile(
        name,
        {
            role: instanceRole.name,
            tags,
        },
    )
    const securityGroup = new aws.ec2.SecurityGroup(
        name,
        {
            vpcId: vpc.id,
            description: 'Private EC2 hosts for the Lixpi agent runner daemon',
            ingress: [],
            egress: [{
                protocol: '-1',
                fromPort: 0,
                toPort: 0,
                cidrBlocks: ['0.0.0.0/0'],
            }],
            tags,
        },
    )

    const baseConfig = {
        ...config.sandbox,
        location: 'lixpi-hosted',
        network: HOSTED_RUNNER_SANDBOX_NETWORK,
        grantRoots: [],
        protectedPaths: [runnerRuntimeDir, runnerStateDir],
    }
    const userData = cluster.name.apply(clusterName => {
        const variables = {
            RUNNER_REGION: region,
            RUNNER_CLUSTER: clusterName,
            RUNNER_GROUP: name,
            RUNNER_RESERVED_MEMORY_MIB: String(reservedMemory),
            RUNNER_CONFIG_JSON: JSON.stringify(baseConfig),
            RUNNER_EGRESS_JSON: JSON.stringify(config.egress ?? {}),
            DRAIN_HOOK: drainHook,
        }
        const script = [
            '#!/bin/sh',
            'set -eu',
            ...Object.entries(variables).map(([key, value]) => `${key  }=${  shellString(value)}`),
            userDataScript,
        ].join('\n')

        if (Buffer.byteLength(script) > 16384)
            throw new Error('Hosted agent runner configuration exceeds the EC2 user data size limit')

        return Buffer.from(script).toString('base64')
    })
    const launchTemplate = new aws.ec2.LaunchTemplate(
        name,
        {
            imageId: config.amiId,
            instanceType: config.instanceType,
            iamInstanceProfile: { name: instanceProfile.name },
            networkInterfaces: [{
                associatePublicIpAddress: false,
                deviceIndex: 0,
                securityGroups: [securityGroup.id],
            }],
            metadataOptions: {
                httpEndpoint: 'enabled',
                httpTokens: 'required',
                httpPutResponseHopLimit: 1,
                httpProtocolIpv6: 'disabled',
            },
            blockDeviceMappings: [{
                deviceName: ami.rootDeviceName,
                ebs: {
                    encrypted: true,
                    deleteOnTermination: true,
                    volumeSize: config.rootVolumeGiB,
                    volumeType: 'gp3',
                },
            }],
            tagSpecifications: [{
                resourceType: 'instance',
                tags,
            }],
            userData,
            tags,
        },
    )
    const capacity = new aws.autoscaling.Group(
        name,
        {
            name,
            minSize: config.minCapacity,
            maxSize: config.maxCapacity,
            desiredCapacity: config.desiredCapacity,
            vpcZoneIdentifiers: privateSubnets.map(subnet => subnet.id),
            launchTemplate: {
                id: launchTemplate.id,
                version: launchTemplate.latestVersion.apply(String),
            },
            initialLifecycleHooks: [{
                name: drainHook,
                lifecycleTransition: 'autoscaling:EC2_INSTANCE_TERMINATING',
                heartbeatTimeout: config.drainTimeoutSeconds,
                defaultResult: 'CONTINUE',
            }],
        },
        {
            dependsOn: [ecsInstancePolicy, hostPolicy],
            ignoreChanges: ['desiredCapacity'],
        },
    )

    const logGroup = new aws.cloudwatch.LogGroup(
        name,
        {
            name: `/ecs/${  name}`,
            retentionInDays: LOG_RETENTION_DAYS,
            tags,
        },
    )
    const taskDefinition = new aws.ecs.TaskDefinition(
        name,
        {
            family: name,
            requiresCompatibilities: ['EC2'],
            networkMode: 'host',
            runtimePlatform: {
                cpuArchitecture: 'X86_64',
                operatingSystemFamily: 'LINUX',
            },
            volumes: [
                {
                    name: 'engine',
                    hostPath: dockerSocket,
                },
                {
                    name: 'runtime',
                    hostPath: runnerRuntimeDir,
                },
                {
                    name: 'state',
                    hostPath: runnerStateDir,
                },
            ],
            containerDefinitions: pulumi.all([natsUrl, logGroup.name]).apply(
                ([servers, logs]) => JSON.stringify([{
                    name: 'agent-runner',
                    image: config.runnerImage,
                    essential: true,
                    user: '0:0',
                    privileged: false,
                    readonlyRootFilesystem: true,
                    linuxParameters: {
                        initProcessEnabled: true,
                        capabilities: { drop: ['ALL'] },
                    },
                    cpu: config.runnerCpuUnits,
                    memory: config.runnerMemoryMiB,
                    stopTimeout: Math.min(config.sandbox.stopTimeoutSeconds + 15, 120),
                    environment: [
                        {
                            name: 'AGENT_RUNNER_VOLUME_INITIALIZER_IMAGE',
                            value: config.runnerImage,
                        },
                        {
                            name: 'NATS_SERVERS',
                            value: servers,
                        },
                        {
                            name: 'NATS_AGENT_RUNNER_NKEY_SEED_FILE',
                            value: `${runnerRuntimeDir  }/credentials/nats.seed`,
                        },
                        {
                            name: 'AGENT_RUNNER_CONFIG_FILE',
                            value: `${runnerRuntimeDir  }/runner.json`,
                        },
                        {
                            name: 'AGENT_RUNNER_STATE_DIRECTORY',
                            value: runnerStateDir,
                        },
                        {
                            name: 'AGENT_RUNNER_DOCKER_SOCKET',
                            value: dockerSocket,
                        },
                    ],
                    mountPoints: [
                        {
                            sourceVolume: 'engine',
                            containerPath: dockerSocket,
                            readOnly: true,
                        },
                        {
                            sourceVolume: 'runtime',
                            containerPath: runnerRuntimeDir,
                            readOnly: true,
                        },
                        {
                            sourceVolume: 'state',
                            containerPath: runnerStateDir,
                            readOnly: false,
                        },
                    ],
                    logConfiguration: {
                        logDriver: 'awslogs',
                        options: {
                            'awslogs-group': logs,
                            'awslogs-region': region,
                            'awslogs-stream-prefix': 'ecs',
                        },
                    },
                }]),
            ),
            tags,
        },
    )
    const service = new aws.ecs.Service(
        name,
        {
            name,
            cluster: cluster.id,
            taskDefinition: taskDefinition.arn,
            schedulingStrategy: 'DAEMON',
            launchType: 'EC2',
            deploymentMinimumHealthyPercent: 0,
            deploymentMaximumPercent: 100,
            tags,
        },
        { dependsOn: [capacity] },
    )

    const scaleOut = new aws.autoscaling.Policy(
        `${name  }-scale-out`,
        {
            autoscalingGroupName: capacity.name,
            policyType: 'SimpleScaling',
            adjustmentType: 'ChangeInCapacity',
            scalingAdjustment: 1,
            cooldown: config.instanceWarmupSeconds,
        },
    )
    const metricDimensions = { AutoScalingGroupName: name }
    const scaleOutAlarm = new aws.cloudwatch.MetricAlarm(
        `${name  }-queue`,
        {
            comparisonOperator: 'GreaterThanOrEqualToThreshold',
            threshold: 1,
            evaluationPeriods: 2,
            treatMissingData: 'notBreaching',
            alarmActions: [scaleOut.arn],
            metricQueries: [
                {
                    id: 'freeslots',
                    returnData: false,
                    metric: {
                        namespace: AGENT_RUNNER_METRIC_NAMESPACE,
                        metricName: 'FreeSlots',
                        dimensions: metricDimensions,
                        period: 60,
                        stat: 'Sum',
                    },
                },
                {
                    id: 'queueage',
                    returnData: false,
                    metric: {
                        namespace: AGENT_RUNNER_METRIC_NAMESPACE,
                        metricName: 'OldestLaunchQueueAge',
                        dimensions: metricDimensions,
                        period: 60,
                        stat: 'Maximum',
                    },
                },
                {
                    id: 'scaleout',
                    expression: `IF((queueage >= ${  config.scaleOutQueueAgeSeconds  }) AND (FILL(freeslots, 0) < 1), 1, 0)`,
                    returnData: true,
                },
            ],
        },
    )

    return {
        autoScalingGroupName: name,
        capacity,
        cluster,
        scaleOutAlarm,
        service,
        taskDefinition,
    }
}
