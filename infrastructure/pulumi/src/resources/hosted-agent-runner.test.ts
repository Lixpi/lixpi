import { spawnSync } from 'node:child_process'
import * as pulumi from '@pulumi/pulumi'
import {
    beforeAll,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import { getHostedAgentRunnerConfig } from './hosted-agent-runner-config.ts'

vi.mock('../constants/logging.ts', () => ({
    LOG_RETENTION_DAYS: 7,
    CONTAINER_INSIGHTS_ENABLED: false,
}))

const rawConfig = {
    amiId: 'ami-1234567890abcdef0',
    instanceType: 'm7i.large',
    rootVolumeGiB: 40,
    minCapacity: 1,
    maxCapacity: 4,
    desiredCapacity: 2,
    runnerImage: `example.test/runner@sha256:${  '1'.repeat(64)}`,
    graphEnvironmentImage: `example.test/agent-environment@sha256:${'3'.repeat(64)}`,
    runnerCpuUnits: 256,
    runnerMemoryMiB: 512,
    hostMemoryHeadroomMiB: 1024,
    hostCpuHeadroomUnits: 256,
    drainTimeoutSeconds: 120,
    scaleOutQueueAgeSeconds: 45,
    instanceWarmupSeconds: 90,
    sandbox: {
        sandboxUser: '1000:1000',
        profiles: [{
            owner: 'lixpi',
            image: `example.test/sandbox@sha256:${  '2'.repeat(64)}`,
            command: ['/bin/sleep', 'infinity'],
        }],
        limits: {
            memoryBytes: 1024 ** 3,
            cpus: 0.5,
            pids: 128,
            tmpBytes: 128 * 1024 ** 2,
        },
        stopTimeoutSeconds: 30,
        maxLeaseMs: 30000,
        capacity: 2,
        allowedCustomerIds: ['example'],
    },
}

const name = 'test-hosted-runner'
const providerCredential = 'sample-runner-key'
const resources: pulumi.runtime.MockResourceArgs[] = []
const inputsFor = (type: string) => resources.find(resource => resource.type === type)?.inputs

const waitForOutput = <Value>(output: pulumi.Output<Value>) =>
    new Promise<Value>(resolve => void output.apply(value => void resolve(value)))

beforeAll(async () => {
    process.env.AWS_REGION = 'us-east-1'
    pulumi.runtime.setMocks(
        {
            newResource: args => {
                resources.push(args)

                return {
                    id: `${args.name  }-id`,
                    state: {
                        ...args.inputs,
                        name: args.inputs.name ?? args.name,
                        arn: `arn:test:${  args.name}`,
                        latestVersion: 1,
                        versionId: 'version-1',
                    },
                }
            },
            call: args => {
                switch (args.token) {
                    case 'aws:ec2/getInstanceType:getInstanceType':
                        return {
                            defaultVcpus: 2,
                            memorySize: 8192,
                            supportedArchitectures: ['x86_64'],
                        }
                    case 'aws:ec2/getAmi:getAmi':
                        return {
                            architecture: 'x86_64',
                            rootDeviceName: '/dev/xvda',
                        }
                    case 'aws:index/getCallerIdentity:getCallerIdentity':
                        return { accountId: '123456789012' }
                    case 'aws:index/getPartition:getPartition':
                        return { partition: 'aws' }
                    default:
                        return args.inputs
                }
            },
        },
        'test',
        'sandbox',
        false,
    )

    const aws = await import('@pulumi/aws')
    const { createHostedAgentRunner } = await import('./hosted-agent-runner.ts')
    const vpc = new aws.ec2.Vpc(
        'test-vpc',
        { cidrBlock: '10.0.0.0/16' },
    )
    const privateSubnet = new aws.ec2.Subnet(
        'test-private-subnet',
        {
            vpcId: vpc.id,
            cidrBlock: '10.0.1.0/24',
        },
    )
    const config = getHostedAgentRunnerConfig(JSON.stringify(rawConfig))!
    const runner = await createHostedAgentRunner({
        name,
        config,
        vpc,
        privateSubnets: [privateSubnet],
        natsUrl: 'nats://internal.test:4222',
        anthropicUseBedrock: true,
        openAiUseBedrock: true,
        stabilityUseBedrock: true,
        providerCredentials: {
            OPENAI_API_KEY: providerCredential,
            GOOGLE_API_KEY: '',
        },
        providerSettings: {
            BYTEPLUS_PROJECT_NAME: 'proof-project',
        },
    })

    await Promise.all([
        waitForOutput(runner.service.id),
        waitForOutput(runner.scaleOutAlarm.id),
        waitForOutput(runner.taskDefinition.containerDefinitions),
    ])
})

describe('Hosted agent runner fleet', () => {
    it('remains off until a valid deployment configuration is supplied', () => {
        expect(getHostedAgentRunnerConfig(undefined)).toBeUndefined()
        expect(getHostedAgentRunnerConfig('')).toBeUndefined()
        expect(() => getHostedAgentRunnerConfig('{}')).toThrow('requires an ECS-optimized')
        expect(() => getHostedAgentRunnerConfig(JSON.stringify({
            ...rawConfig,
            runnerImage: 'example.test/runner:latest',
        }))).toThrow('digest-pinned')
        expect(() => getHostedAgentRunnerConfig(JSON.stringify({
            ...rawConfig,
            egress: {
                httpsCidrs: ['169.254.169.254/32'],
                dnsResolver: '1.1.1.1',
            },
        }))).toThrow('explicit public IPv4')
        expect(getHostedAgentRunnerConfig(JSON.stringify({
            ...rawConfig,
            egress: {
                httpsCidrs: ['1.1.1.1/32'],
                dnsResolver: '8.8.8.8',
            },
        }))?.egress?.httpsCidrs).toEqual(['1.1.1.1/32'])
    })

    it('reserves private EC2 capacity for the dedicated daemon and bounds instance termination', () => {
        const group = inputsFor('aws:autoscaling/group:Group')
        expect(group).toMatchObject({
            minSize: 1,
            maxSize: 4,
            desiredCapacity: 2,
            vpcZoneIdentifiers: ['test-private-subnet-id'],
            initialLifecycleHooks: [{
                lifecycleTransition: 'autoscaling:EC2_INSTANCE_TERMINATING',
                heartbeatTimeout: 120,
                defaultResult: 'CONTINUE',
            }],
        })
        const template = inputsFor('aws:ec2/launchTemplate:LaunchTemplate')!
        expect(template).toMatchObject({
            instanceType: rawConfig.instanceType,
            metadataOptions: {
                httpTokens: 'required',
                httpPutResponseHopLimit: 1,
            },
            networkInterfaces: [expect.objectContaining({
                associatePublicIpAddress: false,
            })],
        })
        expect(inputsFor('aws:ecs/service:Service')).toMatchObject({
            cluster: `${name  }-id`,
            schedulingStrategy: 'DAEMON',
            launchType: 'EC2',
        })
        expect(inputsFor('aws:ecs/service:Service')).not.toHaveProperty('desiredCount')

        const script = Buffer.from(template.userData, 'base64').toString()
        expect(script).toContain("RUNNER_RESERVED_MEMORY_MIB='6144'")
        expect(script).toContain(rawConfig.graphEnvironmentImage)
        expect(script).toContain("RUNNER_BEDROCK_ENABLED='true'")
        expect(script).toContain('ECS_ENABLE_TASK_IAM_ROLE_NETWORK_HOST=$RUNNER_BEDROCK_ENABLED')
        expect(script).toContain('set -- "$@" --internal')
        expect(script).toContain('169.254.0.0/16')
        expect(script).toContain('.drained == true')
        expect(script).not.toContain('NKEY_SEED=')
        expect(script).not.toContain(providerCredential)
        const embeddedHostScript = script.split("<<'HOST_SCRIPT'\n")[1]?.split('\nHOST_SCRIPT\n')[0]
        expect(embeddedHostScript).toBeDefined()
        expect(spawnSync('sh', ['-n'], { input: script }).status).toBe(0)
        expect(spawnSync('sh', ['-n'], { input: embeddedHostScript }).status).toBe(0)
    })

    it('limits enrollment secrets to the instance principal and mounts the engine only on the trusted daemon', () => {
        const policy = (resourceName: string) => JSON.parse(resources.find(resource => resource.type === 'aws:iam/rolePolicy:RolePolicy' && resource.name === resourceName)!.inputs.policy)
        const hostPolicy = policy(`${name}-host`)
        expect(hostPolicy.Statement).toContainEqual({
            Effect: 'Allow',
            Action: 'secretsmanager:GetSecretValue',
            Resource: `arn:aws:secretsmanager:us-east-1:123456789012:secret:${  name  }/nats/i-*`,
            Condition: {
                StringEquals: { 'aws:ResourceTag/LixpiRunnerInstanceArn': '$' + '{ec2:SourceInstanceARN}' },
            },
        })

        const task = inputsFor('aws:ecs/taskDefinition:TaskDefinition')!
        expect(task.taskRoleArn).toBe(`arn:test:${name}-inference`)
        expect(task.executionRoleArn).toBe(`arn:test:${name}-execution`)
        expect(policy(`${name}-execution-secrets`).Statement).toEqual([{
            Effect: 'Allow',
            Action: 'secretsmanager:GetSecretValue',
            Resource: [`arn:test:${name}-openai-api-key`],
        }])
        expect(policy(`${name}-inference`).Statement).toEqual([{
            Effect: 'Allow',
            Action: ['bedrock:ListFoundationModels', 'bedrock:ListInferenceProfiles'],
            Resource: '*',
        }, {
            Effect: 'Allow',
            Action: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
            Resource: [
                'arn:aws:bedrock:*::foundation-model/anthropic.claude*',
                'arn:aws:bedrock:*:123456789012:inference-profile/*anthropic.claude*',
                'arn:aws:bedrock:*::foundation-model/openai.gpt-5.6-luna',
                'arn:aws:bedrock:*:123456789012:inference-profile/*.openai.gpt-5.6-luna',
                'arn:aws:bedrock:*::foundation-model/openai.gpt-5.6-sol',
                'arn:aws:bedrock:*:123456789012:inference-profile/*.openai.gpt-5.6-sol',
                'arn:aws:bedrock:*::foundation-model/openai.gpt-5.6-terra',
                'arn:aws:bedrock:*:123456789012:inference-profile/*.openai.gpt-5.6-terra',
                'arn:aws:bedrock:*::foundation-model/stability.*',
                'arn:aws:bedrock:*:123456789012:inference-profile/*stability.*',
            ],
        }, {
            Effect: 'Allow',
            Action: 'bedrock:InvokeModel',
            Resource: 'arn:aws:bedrock:us-east-1:123456789012:project/default',
        }])
        expect(task.requiresCompatibilities).toEqual(['EC2'])
        expect(task.containerDefinitions).not.toContain(providerCredential)
        const [container] = JSON.parse(task.containerDefinitions)
        expect(container).toMatchObject({
            image: rawConfig.runnerImage,
            privileged: false,
            readonlyRootFilesystem: true,
            secrets: [{
                name: 'OPENAI_API_KEY',
                valueFrom: `arn:test:${name}-openai-api-key:::version-1`,
            }],
            mountPoints: expect.arrayContaining([
                {
                    sourceVolume: 'engine',
                    containerPath: '/var/run/docker.sock',
                    readOnly: true,
                },
                {
                    sourceVolume: 'runtime',
                    containerPath: '/run/lixpi-agent-runner',
                    readOnly: true,
                },
            ]),
            environment: expect.arrayContaining([{
                name: 'NATS_AGENT_RUNNER_NKEY_SEED_FILE',
                value: '/run/lixpi-agent-runner/credentials/nats.seed',
            }, {
                name: 'ANTHROPIC_USE_AWS_BEDROCK_INFERENCE',
                value: 'true',
            }, {
                name: 'OPENAI_USE_AWS_BEDROCK_INFERENCE',
                value: 'true',
            }, {
                name: 'BYTEPLUS_PROJECT_NAME',
                value: 'proof-project',
            }]),
        })
    })

    it('scales out only if pending launches are old and there are zero free slots', () => {
        const alarm = inputsFor('aws:cloudwatch/metricAlarm:MetricAlarm')!
        expect(alarm).toMatchObject({
            alarmActions: [`arn:test:${  name  }-scale-out`],
            treatMissingData: 'notBreaching',
            metricQueries: [
                { metric: {
                    metricName: 'FreeSlots',
                    stat: 'Sum',
                    dimensions: { AutoScalingGroupName: name },
                } },
                { metric: {
                    metricName: 'OldestLaunchQueueAge',
                    stat: 'Maximum',
                    dimensions: { AutoScalingGroupName: name },
                } },
                { expression: 'IF((queueage >= 45) AND (FILL(freeslots, 0) < 1), 1, 0)' },
            ],
        })
    })
})
