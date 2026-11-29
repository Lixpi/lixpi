import * as process from 'process'
import * as aws from '@pulumi/aws'
import * as pulumi from '@pulumi/pulumi'

import { formatStageResourceName } from '@lixpi/constants'

import {
    buildDockerImage,
    type DockerImageBuildResult,
} from '../helpers/docker/build-helpers.ts'

import { LOG_RETENTION_DAYS } from '../constants/logging.ts'

const {
    ORG_NAME,
    STAGE,
} = process.env

export type MainApiServiceArgs = {
    // Infrastructure
    ecsCluster: {
        id: pulumi.Output<string>
        arn: pulumi.Output<string>
        name: pulumi.Output<string>
    }
    vpc: aws.ec2.Vpc
    publicSubnets: aws.ec2.Subnet[]
    privateSubnets: aws.ec2.Subnet[]

    // Service specific
    serviceName?: string
    containerPort?: number
    cpu?: number
    memory?: number
    desiredCount?: number
    agentRunnerAutoScalingGroupName?: string

    // Resource bindings
    resourceBindings: {
        accountAdmissionTableArn?: pulumi.Input<string>
        tables?: {
            [key: string]: aws.dynamodb.Table
        }
    }

    // App configuration
    environment: {
        NODE_OPTIONS: string
        AWS_REGION: string
        STAGE: string
        ORG_NAME: string
        ENVIRONMENT: string
        NATS_SERVERS: string
        NATS_API_NKEY_SEED: string
        NATS_APPLICATION_REGISTRATION: string
        NATS_AGENT_RUNNER_ENROLLMENTS?: string
        NATS_GRAPH_WORKER_ENROLLMENTS?: string
        AGENT_NATIVE_GRAPH_WORKER_ENABLED?: 'true' | 'false'
        AGENT_NATIVE_SANDBOX_RUNNER_ID?: string
        AGENT_NATIVE_SANDBOX_PROFILE_ID?: string
        NATS_REGISTRATION_PASSWORD: string
        ORIGIN_HOST_URL: string
        API_HOST_URL: string
        AUTH0_DOMAIN: string
        AUTH0_API_IDENTIFIER: string
        ACCOUNT_ADMISSION_ENABLED: string
        ACCOUNT_ADMISSION_STREAM: string
        METRICS_ENABLED: 'true'
        METRICS_FAIL_OPEN: 'false'
        METRICS_REQUEST_TIMEOUT_MS: string
        SAVE_LLM_RESPONSES_TO_DEBUG_DIR: string
        AGENT_NATIVE_WORKER_ENABLED?: 'true'
        AGENT_MAX_MODEL_CALLS: string
        AGENT_MAX_TOOL_CALLS: string
        AGENT_MAX_SPECIALIST_CALLS: string
        AGENT_MAX_DELEGATION_CALLS: string
        AGENT_DELEGATION_WAIT_MS: string
        OPENAI_API_KEY: string
        ANTHROPIC_API_KEY: string
        ANTHROPIC_USE_AWS_BEDROCK_INFERENCE: string
        GOOGLE_API_KEY: string
        GOOGLE_VEO_PERSON_GENERATION_PROFILE: string
        STABLE_DIFFUSION_API_KEY: string
        STABILITY_USE_AWS_BEDROCK_INFERENCE: string
        ARK_API_KEY: string
        LLM_TIMEOUT_SECONDS: string
    }

    // Docker build context
    dockerBuildContext: string
    dockerfilePath: string
}

export const createMainApiService = async (args: MainApiServiceArgs) => {
    const {
        ecsCluster,
        vpc,
        publicSubnets,
        privateSubnets,
        serviceName = 'api',
        containerPort = 3000,
        cpu = 512, // 0.5 vCPU
        memory = 512, // 512 MiB
        desiredCount = 1,
        agentRunnerAutoScalingGroupName,
        resourceBindings,
        environment,
        dockerBuildContext,
        dockerfilePath,
    } = args

    if (
        environment.METRICS_ENABLED !== 'true'
        || environment.METRICS_FAIL_OPEN !== 'false'
    )
        throw new Error('Hosted API deployment requires enabled, fail-closed provider usage')

    const metricsTimeoutMs = Number(environment.METRICS_REQUEST_TIMEOUT_MS)

    if (
        !Number.isSafeInteger(metricsTimeoutMs)
        || metricsTimeoutMs <= 0
        || metricsTimeoutMs > 2147483647
    )
        throw new Error('Hosted API deployment requires a valid METRICS_REQUEST_TIMEOUT_MS')

    // Format names consistently
    const formattedServiceName = formatStageResourceName(
        serviceName,
        ORG_NAME,
        STAGE,
    )

    // Build and push main-api Docker image to ECR
    const {
        repository,
        image,
        imageRef,
    } = buildDockerImage({
        imageName: serviceName,
        dockerBuildContext,
        dockerfilePath,
        platforms: ['linux/amd64'],
        push: true,
        buildOnPreview: true,
        noCache: true,
    }) as DockerImageBuildResult

    // ECS Task Execution Role - used by ECS agent
    const executionRole = new aws.iam.Role(
        `${formattedServiceName}-execution-role`,
        {
            assumeRolePolicy: JSON.stringify({
                Version: '2012-10-17',
                Statement: [{
                    Action: 'sts:AssumeRole',
                    Effect: 'Allow',
                    Principal: {
                        Service: 'ecs-tasks.amazonaws.com',
                    },
                }],
            }),
        },
    )

    // Attach policies for task execution
    new aws.iam.RolePolicyAttachment(
        `${formattedServiceName}-execution-policy`,
        {
            role: executionRole.name,
            policyArn: 'arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy',
        },
    )

    // Add ECR permissions to allow pulling images
    new aws.iam.RolePolicyAttachment(
        `${formattedServiceName}-ecr-policy`,
        {
            role: executionRole.name,
            policyArn: 'arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly',
        },
    )

    // ECS Task Role - used by the containers
    const taskRole = new aws.iam.Role(
        `${formattedServiceName}-task-role`,
        {
            assumeRolePolicy: JSON.stringify({
                Version: '2012-10-17',
                Statement: [{
                    Action: 'sts:AssumeRole',
                    Effect: 'Allow',
                    Principal: {
                        Service: 'ecs-tasks.amazonaws.com',
                    },
                }],
            }),
        },
    )

    // Allow containers to access bound DynamoDB tables
    if (
        resourceBindings.tables
        && Object.keys(resourceBindings.tables).length
    )
        new aws.iam.RolePolicy(
            `${formattedServiceName}-dynamo-policy`,
            {
                role: taskRole.name,
                policy: pulumi.all(
                    Object.values(resourceBindings.tables).map(table => table.arn),
                ).apply(
                    arns =>
                        JSON.stringify({
                            Version: '2012-10-17',
                            Statement: [{
                                Effect: 'Allow',
                                Action: [
                                    'dynamodb:BatchGetItem',
                                    'dynamodb:GetItem',
                                    'dynamodb:Query',
                                    'dynamodb:Scan',
                                    'dynamodb:BatchWriteItem',
                                    'dynamodb:PutItem',
                                    'dynamodb:UpdateItem',
                                    'dynamodb:DeleteItem',
                                    'dynamodb:ConditionCheckItem',
                                ],
                                Resource: arns.flatMap(arn => [arn, `${arn}/index/*`]),
                            }],
                        }),
                ),
            },
        )

    // The external account service owns this table. The API can read receipts and condition its own
    // transactions on them, but cannot provision or change account state.
    if (resourceBindings.accountAdmissionTableArn)
        new aws.iam.RolePolicy(
            `${formattedServiceName}-account-admission-policy`,
            {
                role: taskRole.name,
                policy: pulumi.output(resourceBindings.accountAdmissionTableArn).apply(
                    arn => JSON.stringify({
                        Version: '2012-10-17',
                        Statement: [{
                            Effect: 'Allow',
                            Action: ['dynamodb:GetItem', 'dynamodb:ConditionCheckItem'],
                            Resource: [arn],
                        }],
                    }),
                ),
            },
        )

    // Allow containers to access SSM parameters
    const ssmPolicy = new aws.iam.Policy(
        `${formattedServiceName}-ssm-policy`,
        {
            policy: JSON.stringify({
                Version: '2012-10-17',
                Statement: [{
                    Effect: 'Allow',
                    Action: [
                        'ssm:GetParameters',
                        'ssm:GetParameter',
                    ],
                    Resource: `arn:aws:ssm:${aws.config.region}:${aws.config.accountId}:parameter/*`,
                }],
            }),
        },
    )

    new aws.iam.RolePolicyAttachment(
        `${formattedServiceName}-ssm-attachment`,
        {
            role: taskRole.name,
            policyArn: ssmPolicy.arn,
        },
    )

    // Allow the task role to run AWS Bedrock inference for the providers whose
    // {PROVIDER}_USE_AWS_BEDROCK_INFERENCE flag is on. The list actions back the runtime
    // catalog-id -> Bedrock-id resolution (see services/api/src/llm/providers/bedrock-inference.ts);
    // both are harmless when every provider stays on its own API.
    const bedrockPolicy = new aws.iam.Policy(
        `${formattedServiceName}-bedrock-policy`,
        {
            policy: JSON.stringify({
                Version: '2012-10-17',
                Statement: [
                    {
                        Effect: 'Allow',
                        Action: [
                            'bedrock:ListFoundationModels',
                            'bedrock:GetFoundationModel',
                            'bedrock:ListInferenceProfiles',
                            'bedrock:GetInferenceProfile',
                        ],
                        Resource: '*',
                    },
                    {
                        Effect: 'Allow',
                        Action: [
                            'bedrock:InvokeModel',
                            'bedrock:InvokeModelWithResponseStream',
                        ],
                        Resource: [
                            `arn:aws:bedrock:*::foundation-model/anthropic.*`,
                            `arn:aws:bedrock:*::foundation-model/stability.*`,
                            `arn:aws:bedrock:*:${aws.config.accountId}:inference-profile/*`,
                        ],
                    },
                ],
            }),
        },
    )

    new aws.iam.RolePolicyAttachment(
        `${formattedServiceName}-bedrock-attachment`,
        {
            role: taskRole.name,
            policyArn: bedrockPolicy.arn,
        },
    )

    // Create CloudWatch Log Group for Container
    const logGroup = new aws.cloudwatch.LogGroup(
        `${formattedServiceName}-logs`,
        {
            name: `/aws/ecs/${formattedServiceName}`,
            retentionInDays: LOG_RETENTION_DAYS,
        },
    )

    // Create ECS Task Definition
    const taskDefinition = new aws.ecs.TaskDefinition(
        `${formattedServiceName}-task`,
        {
            family: formattedServiceName,
            cpu: `${cpu}`,
            memory: `${memory}`,
            networkMode: 'awsvpc',
            requiresCompatibilities: ['FARGATE'],
            executionRoleArn: executionRole.arn,
            taskRoleArn: taskRole.arn,
            containerDefinitions: pulumi.all([
                logGroup.name,
                imageRef,
            ]).apply(
                ([logGroupName, imageReference]) =>
                    JSON.stringify([{
                        name: formattedServiceName,
                        image: imageReference,
                        cpu: cpu,
                        memory: memory,
                        essential: true,
                        portMappings: [{
                            containerPort: containerPort,
                            protocol: 'tcp',
                        }],
                        environment: Object.entries({
                            ...environment,
                            ...(agentRunnerAutoScalingGroupName && {
                                AGENT_RUNNER_HOSTED_AUTO_SCALING_GROUP_NAME: agentRunnerAutoScalingGroupName,
                            }),
                        }).map(
                            ([name, value]) => ({
                                name,
                                value: value || '',
                            }),
                        ),
                        logConfiguration: {
                            logDriver: 'awslogs',
                            options: {
                                'awslogs-group': logGroupName,
                                'awslogs-region': aws.config.region,
                                'awslogs-stream-prefix': 'ecs',
                                'awslogs-create-group': 'true',
                            },
                        },
                        healthCheck: {
                            command: ['CMD-SHELL', `curl -f http://localhost:${containerPort}/health-check || exit 1`],
                            interval: 10,
                            timeout: 5,
                            retries: 2,
                            startPeriod: 5,
                        },
                    }]),
            ),
        },
        {
            dependsOn: [image],
        },
    )

    // Security group for the ECS tasks
    const taskSecurityGroup = new aws.ec2.SecurityGroup(
        `${formattedServiceName}-task-sg`,
        {
            vpcId: vpc.id,
            description: 'Security group for the API ECS tasks',
            ingress: [],
            egress: [
                {
                    // Allow all outbound traffic
                    protocol: '-1',
                    fromPort: 0,
                    toPort: 0,
                    cidrBlocks: ['0.0.0.0/0'],
                    description: 'Allow all outbound traffic',
                },
            ],
        },
    )

    // Create ECS Service
    const ecsService = new aws.ecs.Service(
        `${formattedServiceName}-service`,
        {
            cluster: ecsCluster.id,
            taskDefinition: taskDefinition.arn,
            desiredCount,
            launchType: 'FARGATE',
            schedulingStrategy: 'REPLICA',
            deploymentMinimumHealthyPercent: 50,
            deploymentMaximumPercent: 200,
            deploymentCircuitBreaker: {
                enable: true,
                rollback: true,
            },
            networkConfiguration: {
                subnets: privateSubnets.map(subnet => subnet.id), // Changed from publicSubnets to privateSubnets
                securityGroups: [taskSecurityGroup.id],
                assignPublicIp: false, // Changed from true to false since we're in private subnets
            },
            forceNewDeployment: true, // Ensure we deploy a fresh version on updates
            enableEcsManagedTags: true,
            propagateTags: 'SERVICE',
            waitForSteadyState: true, // Wait until service reaches a steady state before considering deployment complete
            forceDelete: true,
        },
        {
            customTimeouts: {
                create: '10m',
                update: '10m',
                delete: '10m',
            },
            // Force replacement when image changes
            replaceOnChanges: [
                'taskDefinition',
            ],
        },
    )

    return {
        repository,
        image,
        imageRef,
        taskDefinition,
        executionRole,
        taskRole,
        logGroup,
        ecsService,
        taskSecurityGroup,

        // Outputs
        outputs: {
            containerName: formattedServiceName,
            serviceName: ecsService.name,
            serviceArn: ecsService.id,
            containerPort,
        },
    }
}
