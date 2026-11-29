import { readNativeGraphWorkerEnrollments } from '@lixpi/constants'
import {
    graphOwnerPermissions,
    graphWorkerPermissions,
} from '@lixpi/nats-subject-registry/registration'

type Direction = {
    allow?: string[]
    deny?: string[]
}
type ServiceRegistration = {
    userId: string
    publicKey: string
    account: string
    permissions?: {
        pub?: Direction
        sub?: Direction
        resp?: unknown
    }
}

const matchesDirection = (
    direction: Direction | undefined,
    expected: string[],
): boolean => Array.isArray(direction?.allow)
    && direction.allow.length === expected.length
    && !direction.deny?.length
    && expected.every(subject => direction.allow!.includes(subject))

export const activeNativeGraphWorkers = (env: Record<string, string | undefined>): string[] => {
    const enabled = env.AGENT_NATIVE_GRAPH_WORKER_ENABLED

    if (
        !enabled
        || enabled === 'false'
    )
        return []

    if (enabled !== 'true')
        throw new Error('AGENT_NATIVE_GRAPH_WORKER_ENABLED must be true or false')

    const workers = readNativeGraphWorkerEnrollments(env.NATS_GRAPH_WORKER_ENROLLMENTS)

    if (!workers.length)
        throw new Error('Native graph worker execution requires NATS_GRAPH_WORKER_ENROLLMENTS')

    const envelope = JSON.parse(env.NATS_APPLICATION_REGISTRATION ?? '{}') as { payload?: string }
    const manifest = JSON.parse(
        Buffer.from(envelope.payload ?? '', 'base64').toString('utf8'),
    ) as { services?: ServiceRegistration[] }
    const services = Array.isArray(manifest.services) ? manifest.services : []
    const api = services.find(service => service.userId === 'svc:api')

    // The broker verifies the signed manifest before the API opens its
    // application connection. Validate the selected subset before startup.
    for (const worker of workers) {
        const signed = services.find(service => service.userId === `svc:graph-worker-${worker.instanceId}`)
        const {
            pub,
            sub,
        } = graphWorkerPermissions(worker.instanceId)
        const owner = graphOwnerPermissions(worker.instanceId)

        if (
            signed?.publicKey !== worker.publicKey
            || signed.account !== 'AUTH'
            || signed.permissions?.resp
            || !matchesDirection(signed.permissions?.pub, pub.allow)
            || !matchesDirection(signed.permissions?.sub, sub.allow)
            || !owner.pub.every(subject => api?.permissions?.pub?.allow?.includes(subject))
            || !owner.sub.every(subject => api?.permissions?.sub?.allow?.includes(subject))
        )
            throw new Error('The signed NATS registration does not match the native graph worker enrollment')
    }

    return workers.map(worker => worker.instanceId)
}
