import {
    type Msg,
    type NatsConnection,
} from '@nats-io/transport-node'

export const synadiaParticipantScope = (
    runnerId: string,
    instanceId: string,
): string => `conversation.synadia.${Buffer.from(runnerId).toString('hex')}.${Buffer.from(instanceId).toString('hex')}`

// The SDK retains its standard subjects. Map them to the one authenticated
// Lixpi binding at the broker boundary. Reply subjects stay on the request's
// existing inbox so the broker can enforce its bounded response grant.
export const scopedSynadiaConnection = (
    connection: NatsConnection,
    scope: string,
): NatsConnection => {
    const prefix = `${scope}.`
    const scoped = (subject: string): string => (subject.startsWith('_INBOX.') ? subject : `${prefix}${subject}`)
    const unscoped = (message: Msg): Msg =>
        new Proxy(
            message,
            {
                get(
                    target,
                    property,
                ) {
                    if (
                        property === 'subject'
                        && target.subject.startsWith(prefix)
                    )
                        return target.subject.slice(prefix.length)

                    const value = Reflect.get(target, property)

                    return typeof value === 'function' ? value.bind(target) : value
                },
            },
        )
    const subscribe: NatsConnection['subscribe'] = (
        subject,
        options,
    ) => {
        const callback = options?.callback

        return connection.subscribe(
            scoped(subject),
            callback ? {
                ...options,
                callback: (error, message) => callback(error, error ? message : unscoped(message)),
            } : options,
        )
    }
    const publish: NatsConnection['publish'] = (
        subject,
        data,
        options,
    ) => connection.publish(
        scoped(subject),
        data,
        options,
    )
    const request: NatsConnection['request'] = (
        subject,
        data,
        options,
    ) => connection.request(
        scoped(subject),
        data,
        options,
    )
    const requestMany: NatsConnection['requestMany'] = (
        subject,
        data,
        options,
    ) => connection.requestMany(
        scoped(subject),
        data,
        options,
    )

    return new Proxy(
        connection,
        {
            get(
                target,
                property,
            ) {
                switch (property) {
                    case 'subscribe':
                        return subscribe
                    case 'publish':
                        return publish
                    case 'request':
                        return request
                    case 'requestMany':
                        return requestMany
                    default: {
                        const value = Reflect.get(target, property)

                        return typeof value === 'function' ? value.bind(target) : value
                    }
                }
            },
        },
    )
}
