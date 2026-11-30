import {
    readAgentRunnerEnrollments,
    type AgentRunnerEnrollment,
    type AgentRunnerCapability,
} from '@lixpi/nats-subject-registry/agent-runner-enrollment'
import {
    isAgentFileResource,
    supportsAgentRunnerAuthMode,
    type AgentFileResource,
    type AgentOrchestrationOptions,
    type ConversationParticipantHarness,
    type AgentOrchestrationAuthMode,
} from '@lixpi/constants'
import {
    type default as NatsService,
    type MessageHandler,
} from '@lixpi/nats-service'
import {
    type ConversationRepository,
} from '../llm/agent/conversation-repository.ts'

type Profile = {
    profileId: string
    harness: ConversationParticipantHarness
    owner: string
    authModes?: AgentOrchestrationAuthMode[]
    fileResources?: AgentFileResource[]
    codexSettingsSignIn?: true
}
type Advertisement = {
    runnerId: string
    location: string
    profiles: Profile[]
    capacity: number
    freeSlots: number
    activeInstances: number
    accepting: boolean
}

export const allowsLocalClaudeRunner = (
    enrollment: AgentRunnerEnrollment | undefined,
    capability: AgentRunnerCapability,
    environment = process.env,
): boolean =>
    environment.ENVIRONMENT === 'local'
        && enrollment?.location === 'customer'
        && enrollment.runnerId === environment.AGENT_NATIVE_SANDBOX_RUNNER_ID
        && enrollment.capabilities?.includes(capability) === true

export const eligibleRunnerAdvertisement = (
    enrollment: AgentRunnerEnrollment,
    input: unknown,
): Advertisement | undefined => {
    if (
        !input
        || typeof input !== 'object'
    )
        return undefined

    const data = input as Partial<Advertisement>

    if (
        data.runnerId !== enrollment.runnerId
        || data.location !== enrollment.location
        || !Number.isSafeInteger(data.capacity)
        || data.capacity! < 0
        || !Number.isSafeInteger(data.freeSlots)
        || data.freeSlots! < 0
        || data.freeSlots! > data.capacity!
        || !Number.isSafeInteger(data.activeInstances)
        || data.activeInstances! < 0
        || typeof data.accepting !== 'boolean'
        || !Array.isArray(data.profiles)
        || data.profiles.length > enrollment.profileIds.length
    )
        return undefined

    const profiles: Profile[] = []

    for (const profile of data.profiles) {
        const authModes = profile?.authModes
        const fileResources = profile?.fileResources

        if (
            !profile
            || !enrollment.profileIds.includes(profile.profileId)
            || profiles.some(other => other.profileId === profile.profileId)
            || !['lixpi', 'claude-code', 'codex', 'custom'].includes(profile.harness)
            || !['customer', 'lixpi'].includes(profile.owner)
            || (authModes !== undefined && (!Array.isArray(authModes) || !authModes.every(
                mode => ['customer-sign-in', 'customer-api-key', 'lixpi-metered'].includes(mode),
            )))
            || (fileResources !== undefined && (enrollment.location !== 'customer' || !Array.isArray(fileResources) || fileResources.length > 32 || !fileResources
                .every(isAgentFileResource) || new Set(
                    fileResources.map(resource => resource.resourceId),
                ).size !== fileResources.length))
            || (enrollment.location === 'lixpi-hosted' && (profile.owner !== 'lixpi' || profile.harness === 'custom'))
        )
            return undefined

        profiles.push({
            profileId: profile.profileId,
            harness: profile.harness,
            owner: profile.owner,
            ...(fileResources?.length && { fileResources: fileResources.map(
                ({
                    resourceId,
                    revision,
                    label,
                    accessModes,
                }) => ({
                    resourceId,
                    revision,
                    label,
                    accessModes,
                }),
            ) }),
            ...(profile.codexSettingsSignIn === true && profile.harness === 'codex' && profile.owner === 'customer' && allowsLocalClaudeRunner(
                enrollment,
                'codex-customer-sign-in',
            ) && { codexSettingsSignIn:true as const }),
            ...(authModes ? { authModes: authModes.filter(
                mode => !(mode === 'customer-sign-in' && profile.codexSettingsSignIn && !allowsLocalClaudeRunner(enrollment, 'codex-customer-sign-in')) && supportsAgentRunnerAuthMode(
                    profile.harness,
                    mode,
                    allowsLocalClaudeRunner(enrollment, 'claude-customer-sign-in') && profile.owner === 'customer',
                ),
            ) } : {}),
        })
    }

    return {
        runnerId: enrollment.runnerId,
        location: enrollment.location,
        profiles,
        capacity: data.capacity!,
        accepting: data.accepting,
        freeSlots: data.freeSlots!,
        activeInstances: data.activeInstances!,
    }
}

export class AgentRunnerDirectory {
    private readonly enrolled = new Map<string, AgentRunnerEnrollment>()
    private subscription?: { unsubscribe: () => void }

    constructor(
        private readonly service: NatsService,
        private readonly repository: ConversationRepository,
        config: string | undefined,
    ) {
        for (const runner of readAgentRunnerEnrollments(config))
            this.enrolled.set(
                Buffer.from(runner.runnerId).toString('hex'),
                runner,
            )
    }

    readonly inventory = async (
        runnerId: string,
        customerId: string,
    ): Promise<Advertisement | undefined> => {
        const enrollment = this.enrollment(runnerId)

        if (
            !enrollment
            || (enrollment.location === 'customer' && enrollment.customerId !== customerId)
        )
            return undefined

        const pool = enrollment.location === 'customer' ? `CUSTOMER#${customerId}` : 'HOSTED'
        const row = await this.repository.read<Advertisement & {registeredAt:number}>(
            `RUNNERS#${pool}`,
            `RUNNER#${Buffer.from(runnerId).toString('hex')}`,
        )

        // Runners refresh their announcement every 15 seconds.
        if (
            !row
            || row.registeredAt < Date.now() - 45_000
        )
            return undefined

        return eligibleRunnerAdvertisement(enrollment, row)
    }

    get enrollments(): IterableIterator<AgentRunnerEnrollment> {
        return this.enrolled.values()
    }

    get enabled(): boolean {
        return this.enrolled.size > 0
    }

    readonly enrollment = (runnerId: string): AgentRunnerEnrollment | undefined => this.enrolled.get(
        Buffer.from(runnerId).toString('hex'),
    )

    readonly listEnrolledProfiles = (customerId: string): AgentOrchestrationOptions['profiles'] =>
        [...this.enrolled.values()].filter(runner => runner.location === 'lixpi-hosted' || runner.customerId === customerId).flatMap(
            runner => runner.profileIds.map(
                profileId => ({
                    runnerId: runner.runnerId,
                    profileId,
                    location: runner.location,
                }),
            ),
        )

    readonly listLiveProfiles = async (customerId: string) => {
        const enrolled = this.listEnrolledProfiles(customerId)
        const runnerIds = [...new Set(
            enrolled.map(profile => profile.runnerId),
        )]
        const rows = await Promise.all(
            runnerIds.map(async runnerId => {
                const live = await this.inventory(runnerId, customerId)
                const location = this.enrollment(runnerId)?.location

                return live?.accepting
                    && location
                    ? live.profiles.map(
                        profile => ({
                            ...profile,
                            runnerId,
                            location,
                        }),
                    )
                    : []
            }),
        )

        return rows.flat()
    }

    start(): void {
        if (
            !this.enrolled.size
            || this.subscription
        )
            return

        const connection = this.service.getConnection()

        if (!connection)
            throw new Error('Runner directory requires a service connection')

        this.subscription = connection.subscribe(
            'conversation.runner.*.register',
            {
                queue: 'agent-runner-directory',
                callback: (error, message) => {
                    if (!error)
                        void this.register(message)
                },
            },
        )
    }

    stop(): void {
        this.subscription?.unsubscribe()
        this.subscription = undefined
    }

    private async register(message: Parameters<MessageHandler>[1]): Promise<void> {
        const token = message.subject.split('.')[2]
        const runner = this.enrolled.get(token)

        if (
            !runner
            || !message.reply?.startsWith(`_INBOX.runner.${token}.`)
        )
            return

        let accepted = false

        try {
            const advertisement = message.data.byteLength <= 65_536
                ? eligibleRunnerAdvertisement(
                    runner,
                    message.json(),
                )
                : undefined

            if (advertisement) {
                const scope = runner.location === 'customer' ? `CUSTOMER#${runner.customerId}` : 'HOSTED'
                await this.repository.commit([this.repository.replace(
                    `RUNNERS#${scope}`,
                    `RUNNER#${token}`,
                    {
                        ...advertisement,
                        registeredAt: Date.now(),
                    },
                )])
                accepted = true
            }
        } catch {
            // Malformed input and an uncommitted registration both require a retry.
        }

        message.respond(
            JSON.stringify({ accepted }),
        )
    }
}
