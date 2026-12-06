import { isIPv4 } from 'node:net'

type SandboxProfile = {
    owner: 'lixpi'
    image: string
}

export type HostedAgentRunnerConfig = {
    amiId: string
    instanceType: string
    rootVolumeGiB: number
    minCapacity: number
    desiredCapacity: number
    maxCapacity: number
    runnerImage: string
    graphEnvironmentImage: string
    runnerCpuUnits: number
    runnerMemoryMiB: number
    hostMemoryHeadroomMiB: number
    hostCpuHeadroomUnits: number
    drainTimeoutSeconds: number
    scaleOutQueueAgeSeconds: number
    instanceWarmupSeconds: number
    egress?: {
        httpsCidrs: string[]
        dnsResolver: string
    }
    sandbox: {
        sandboxUser: string
        profiles: SandboxProfile[]
        limits: {
            memoryBytes: number
            cpus: number
            pids: number
            tmpBytes: number
        }
        stopTimeoutSeconds: number
        maxLeaseMs: number
        capacity: number
        allowedCustomerIds: string[]
    }
}

export const AGENT_RUNNER_METRIC_NAMESPACE = 'Lixpi/AgentRunner'

export const HOSTED_RUNNER_SANDBOX_NETWORK = 'lixpi-agent-sandboxes'

const digestPinned = /^[^\s@]+@sha256:[a-f0-9]{64}$/
const blockedIpv4Cidrs = [
    '0.0.0.0/8',
    '10.0.0.0/8',
    '100.64.0.0/10',
    '127.0.0.0/8',
    '169.254.0.0/16',
    '172.16.0.0/12',
    '192.0.0.0/24',
    '192.0.2.0/24',
    '192.168.0.0/16',
    '198.18.0.0/15',
    '198.51.100.0/24',
    '203.0.113.0/24',
    '224.0.0.0/3',
]

const isPositiveInteger = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0

const isPositiveNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0

const invalidConfig = (message: string): never => {
    throw new Error(`AGENT_RUNNER_HOSTED_CONFIG ${message}`)
}

const cidrRange = (cidr: string): [number, number] | undefined => {
    const [address, prefix, extra] = cidr.split('/')

    if (
        !isIPv4(address)
        || !/^(?:[1-9]|[12][0-9]|3[0-2])$/.test(prefix)
        || extra !== undefined
    )
        return undefined

    const addressValue = address.split('.').reduce((value, octet) => value * 256 + Number(octet), 0)
    const size = 2 ** (32 - Number(prefix))

    if (addressValue % size !== 0)
        return undefined

    return [addressValue, addressValue + size - 1]
}

const isPublicCidr = (cidr: unknown): boolean => {
    if (typeof cidr !== 'string')
        return false

    const range = cidrRange(cidr)

    if (!range)
        return false

    return !blockedIpv4Cidrs.some(blocked => {
        const [start, end] = cidrRange(blocked)!

        return range[0] <= end && range[1] >= start
    })
}

export const getHostedAgentRunnerConfig = (setting: string | undefined): HostedAgentRunnerConfig | undefined => {
    if (!setting)
        return undefined

    let config: HostedAgentRunnerConfig

    try {
        config = JSON.parse(setting) as HostedAgentRunnerConfig
    } catch {
        invalidConfig('must contain a JSON object')
    }

    if (
        !config
        || !/^ami-[a-f0-9]+$/.test(config.amiId)
        || !/^[a-z0-9]+[.][a-z0-9]+$/.test(config.instanceType)
        || !digestPinned.test(config.runnerImage)
        || !digestPinned.test(config.graphEnvironmentImage)
    )
        invalidConfig('requires an ECS-optimized AL2023 AMI ID, an EC2 instance type, and digest-pinned runner and graph environment images')

    if (
        ![config.rootVolumeGiB, config.minCapacity, config.desiredCapacity, config.maxCapacity, config.runnerCpuUnits, config.runnerMemoryMiB, config.hostMemoryHeadroomMiB, config.hostCpuHeadroomUnits, config.drainTimeoutSeconds, config.scaleOutQueueAgeSeconds, config.instanceWarmupSeconds]
            .every(isPositiveInteger)
        || config.minCapacity > config.desiredCapacity
        || config.desiredCapacity > config.maxCapacity
        || config.drainTimeoutSeconds < 30
        || config.drainTimeoutSeconds > 7200
    )
        invalidConfig('requires positive host and scaling values, minimum <= desired <= maximum, and a drain timeout from 30 to 7200 seconds')

    const sandbox = config.sandbox

    if (
        !sandbox
        || !/^[1-9][0-9]*:[1-9][0-9]*$/.test(sandbox.sandboxUser)
        || !isPositiveInteger(sandbox.capacity)
        || !isPositiveInteger(sandbox.stopTimeoutSeconds)
        || sandbox.stopTimeoutSeconds > 120
        || sandbox.stopTimeoutSeconds + 20 >= config.drainTimeoutSeconds
        || !isPositiveInteger(sandbox.maxLeaseMs)
        || !sandbox.limits
        || !isPositiveInteger(sandbox.limits.memoryBytes)
        || !isPositiveNumber(sandbox.limits.cpus)
        || !isPositiveInteger(sandbox.limits.pids)
        || !isPositiveInteger(sandbox.limits.tmpBytes)
        || sandbox.limits.tmpBytes > sandbox.limits.memoryBytes
    )
        invalidConfig('requires an unprivileged sandbox user, positive limits and a stop timeout that fits the host drain window')

    if (
        !Array.isArray(sandbox.allowedCustomerIds)
        || sandbox.allowedCustomerIds.length === 0
        || sandbox.allowedCustomerIds.some(id => typeof id !== 'string' || !id)
        || !Array.isArray(sandbox.profiles)
        || sandbox.profiles.length === 0
        || sandbox.profiles.some(profile => profile?.owner !== 'lixpi' || !digestPinned.test(profile.image))
    )
        invalidConfig('requires an explicit customer allowlist and Lixpi-owned, digest-pinned sandbox profiles')

    if (
        config.egress !== undefined
        && (!Array.isArray(config.egress?.httpsCidrs) || config.egress.httpsCidrs.length === 0 || !config.egress.httpsCidrs.every(isPublicCidr) || !isPublicCidr(
            `${config.egress.dnsResolver}/32`,
        ))
    )
        invalidConfig('egress requires an explicit public IPv4 HTTPS allowlist and public DNS resolver')

    return config
}
