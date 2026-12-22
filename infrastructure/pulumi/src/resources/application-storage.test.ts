import {
    beforeAll,
    describe,
    expect,
    it,
    vi,
} from 'vitest'
import * as pulumi from '@pulumi/pulumi'

vi.mock('../helpers/docker/build-helpers.ts', () => ({
    buildDockerImage: ({ imageName }: { imageName: string }) => ({
        imageRef: 'test:local',
        image: new pulumi.ComponentResource('test:build:Image', `${imageName}-application-image`),
        repository: undefined,
    }),
}))
vi.mock('../constants/logging.ts', () => ({
    LOG_RETENTION_DAYS: 7,
    CONTAINER_INSIGHTS_ENABLED: false,
}))

const providerUsageEnvironment = {
    METRICS_ENABLED: 'true',
    METRICS_FAIL_OPEN: 'false',
    METRICS_REQUEST_TIMEOUT_MS: '4500',
} as const
const resources: pulumi.runtime.MockResourceArgs[] = []
const resolveOutput = <T>(value: pulumi.Input<T>): Promise<T> => new Promise(resolve => void pulumi.output(value).apply(result => void resolve(result)))
const readTaskEnvironment = (definitions: string): Record<string, string> => {
    const [container] = JSON.parse(definitions) as Array<{
        environment: Array<{
            name: string
            value: string
        }>
    }>

    return Object.fromEntries(container.environment.map(entry => [entry.name, entry.value]))
}
let tableArns: string[]
let deployApiWithUsageReporting: () => Promise<string>

beforeAll(async () => {
    process.env.ORG_NAME = 'test'
    process.env.STAGE = 'storage'
    process.env.ENVIRONMENT = 'production'
    process.env.AWS_REGION = 'us-east-1'
    pulumi.runtime.setMocks({
        newResource: args => {
            resources.push(args)

            return {
                id: `${args.name}-id`,
                state: {
                    ...args.inputs,
                    arn: `arn:aws:test:us-east-1:123456789012:${args.name}`,
                    name: args.inputs.name ?? args.name,
                },
            }
        },
        call: args => args.inputs,
    }, 'test', 'storage', false)
    const aws = await import('@pulumi/aws')
    const { createDynamoDbTables } = await import('./db/DynamoDB-tables.ts')
    const { createEcsCluster } = await import('./ECS-cluster.ts')
    const { createMainApiService } = await import('./main-api-service.ts')
    const vpc = new aws.ec2.Vpc('application-vpc', { cidrBlock: '10.0.0.0/16' })
    const privateSubnets = ['a', 'b'].map((zone, index) => new aws.ec2.Subnet(`private-${zone}`, {
        vpcId: vpc.id,
        cidrBlock: `10.0.${index}.0/24`,
    }))
    const cluster = await createEcsCluster({
        vpc,
        publicSubnets: [],
        privateSubnets,
        clusterName: 'Application',
    })
    const {
        outputs,
        ...tables
    } = await createDynamoDbTables()
    expect(outputs).not.toHaveProperty('applicationEventJournalTableName')
    const args = {
        ecsCluster: {
            id: cluster.outputs.clusterId,
            arn: cluster.outputs.clusterArn,
            name: cluster.outputs.clusterName,
        },
        vpc,
        publicSubnets: [],
        privateSubnets,
        resourceBindings: {
            tables,
            accountAdmissionTableArn: 'arn:aws:dynamodb:us-east-1:123456789012:table/Test-Account-Admission-Storage',
        },
        environment: {
            NATS_SERVERS: 'nats://broker:4222',
            NATS_API_NKEY_SEED: 'synthetic-api-seed',
        } as any,
        dockerBuildContext: 'unused',
        dockerfilePath: 'unused',
    }
    const api = await createMainApiService(args)
    deployApiWithUsageReporting = async () => {
        const usageApi = await createMainApiService({
            ...args,
            serviceName: 'usage-api',
            environment: {
                ...args.environment,
                ...providerUsageEnvironment,
            },
        })

        return await resolveOutput(usageApi.taskDefinition.containerDefinitions)
    }

    tableArns = await Promise.all(Object.values(tables).map(table => resolveOutput(table.arn)))
    await Promise.all([resolveOutput(api.ecsService.urn), resolveOutput(api.taskDefinition.containerDefinitions)])
    await vi.waitFor(() => expect(resources.some(resource => resource.name.endsWith('-dynamo-policy'))).toBe(true))
})

describe('API deployment with native NATS storage', () => {
    it.each([
        ['METRICS_ENABLED', '', 'METRICS_ENABLED must be true or false'],
        ['METRICS_ENABLED', 'TRUE', 'METRICS_ENABLED must be true or false'],
        ['METRICS_FAIL_OPEN', 'TRUE', 'METRICS_FAIL_OPEN must be true or false'],
        ['METRICS_FAIL_OPEN', 'true', 'Enabled provider usage reporting requires fail-closed authorization'],
        ['METRICS_REQUEST_TIMEOUT_MS', '0', 'METRICS_REQUEST_TIMEOUT_MS'],
        ['METRICS_REQUEST_TIMEOUT_MS', '2147483648', 'METRICS_REQUEST_TIMEOUT_MS'],
    ])('rejects %s=%s before creating infrastructure', async (setting, value, error) => {
        const { createMainApiService } = await import('./main-api-service.ts')
        const before = resources.length
        const environment = {
            ...providerUsageEnvironment,
            [setting]: value,
        }
        await expect(createMainApiService({ environment } as any)).rejects.toThrow(error)
        expect(resources).toHaveLength(before)
    })

    it('uses the same conversation table definition locally and in deployment', async () => {
        const { getTableDefinitions } = await import('./db/DynamoDB-tables.ts')
        const definition = getTableDefinitions().agentConversationsTable
        const deployed = resources.find(resource => resource.type === 'aws:dynamodb/table:Table' && resource.inputs.name === definition.name)
        expect(definition).toMatchObject({
            hashKey: 'pk',
            rangeKey: 'sk',
            attributes: [{
                name: 'pk',
                type: 'S',
            }, {
                name: 'sk',
                type: 'S',
            }],
        })
        expect(deployed?.inputs).toMatchObject(definition)
        expect(definition).not.toHaveProperty('globalSecondaryIndexes')
    })

    it('deploys the workspace tree tables and the grant index from the shared key schemas', async () => {
        const { getTableDefinitions } = await import('./db/DynamoDB-tables.ts')
        const definitions = getTableDefinitions()
        const deployed = (name: string) => resources.find(resource => resource.type === 'aws:dynamodb/table:Table' && resource.inputs.name === name)?.inputs

        expect(definitions.workspaceTreeTable).toMatchObject({
            hashKey: 'pk',
            rangeKey: 'sk',
        })
        expect(deployed(definitions.workspaceTreeTable.name)).toMatchObject(definitions.workspaceTreeTable)
        expect(definitions.workspaceTreeLocksTable).toMatchObject({ hashKey: 'organizationId' })
        expect(definitions.workspaceTreeLocksTable).not.toHaveProperty('rangeKey')
        expect(deployed(definitions.workspaceTreeLocksTable.name)).toMatchObject(definitions.workspaceTreeLocksTable)
        expect(deployed(definitions.workspacesAccessListTable.name)?.globalSecondaryIndexes).toEqual([{
            name: 'workspaceId-userId',
            hashKey: 'workspaceId',
            rangeKey: 'userId',
            projectionType: 'ALL',
        }])
    })

    it('deploys the composition registry from the shared key schema without expiring rows', async () => {
        const { getTableDefinitions } = await import('./db/DynamoDB-tables.ts')
        const definition = getTableDefinitions().compositionsTable
        const deployed = resources.find(resource => resource.type === 'aws:dynamodb/table:Table' && resource.inputs.name === definition.name)

        expect(definition).toMatchObject({
            hashKey: 'pk',
            rangeKey: 'sk',
        })
        expect(deployed?.inputs).toMatchObject(definition)
        expect(deployed?.inputs).not.toHaveProperty('ttl')
        expect(deployed?.inputs.deletionProtectionEnabled).toBe(true)
    })

    it('creates domain tables without an application journal or content bucket', () => {
        expect(resources.some(resource => resource.type.startsWith('aws:s3/'))).toBe(false)
        const tables = resources.filter(resource => resource.type === 'aws:dynamodb/table:Table')
        expect(tables.length).toBeGreaterThan(0)
        expect(tables.some(resource => resource.inputs.name.includes('Application-Event-Journal'))).toBe(false)

        for (const table of tables)
            expect(table.inputs.pointInTimeRecovery).toEqual({
                enabled: true,
                recoveryPeriodInDays: 35,
            })
    })

    it('configures the API with NATS credentials and no archive or migration environment', () => {
        const task = resources.find(resource => resource.type === 'aws:ecs/taskDefinition:TaskDefinition')!
        const environment = readTaskEnvironment(task.inputs.containerDefinitions)
        expect(environment).toEqual({
            NATS_SERVERS: 'nats://broker:4222',
            NATS_API_NKEY_SEED: 'synthetic-api-seed',
            METRICS_ENABLED: 'false',
            METRICS_FAIL_OPEN: 'false',
            METRICS_REQUEST_TIMEOUT_MS: '3000',
        })
        expect(task.inputs).toMatchObject({
            requiresCompatibilities: ['FARGATE'],
            networkMode: 'awsvpc',
        })
        const service = resources.find(resource => resource.type === 'aws:ecs/service:Service')!.inputs
        expect(service).toMatchObject({
            launchType: 'FARGATE',
            networkConfiguration: { assignPublicIp: false },
        })
        expect(service.networkConfiguration.subnets).toEqual(['private-a-id', 'private-b-id'])
    })

    it('grants domain-table access without S3 content or ECS migration permissions', () => {
        const policies = resources.filter(resource => resource.type === 'aws:iam/rolePolicy:RolePolicy').map(resource => JSON.parse(resource.inputs.policy))
        const statements = policies.flatMap(policy => policy.Statement)
        const tableStatements = statements.filter(statement => statement.Action.some?.((action: string) => action.startsWith('dynamodb:')))
        expect(tableStatements).toHaveLength(2)
        const writer = tableStatements.find(statement => statement.Action.includes('dynamodb:PutItem'))
        expect(writer.Resource.toSorted()).toEqual(tableArns.flatMap(arn => [arn, `${arn}/index/*`]).toSorted())
        expect(writer.Action).toEqual(expect.arrayContaining(['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:ConditionCheckItem']))
        const admission = tableStatements.find(statement => !statement.Action.includes('dynamodb:PutItem'))
        expect(admission).toEqual({
            Effect: 'Allow',
            Action: ['dynamodb:GetItem', 'dynamodb:ConditionCheckItem'],
            Resource: ['arn:aws:dynamodb:us-east-1:123456789012:table/Test-Account-Admission-Storage'],
        })
        expect(resources.filter(resource => resource.type === 'aws:dynamodb/table:Table').some(resource => resource.inputs.name.includes('Admission'))).toBe(false)
        const actions: string[] = statements.flatMap(statement => statement.Action)
        expect(actions.filter(action => action.startsWith('s3:') || action.startsWith('ecs:'))).toEqual([])
    })

    it('preserves explicit enabled, fail-closed usage reporting in the ECS task', async () => {
        const environment = readTaskEnvironment(await deployApiWithUsageReporting())
        expect(environment).toMatchObject(providerUsageEnvironment)
    })
})
