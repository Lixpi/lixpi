import {
    type AgentsGraph,
    type AgentsGraphEdge,
    type AgentsGraphNode,
} from './workspace-agents-graph.ts'

const workKinds = new Set([
    'task',
    'attempt',
    'turn',
    'run',
])
const traceEdges = new Set([
    'Attempt for task',
    'Attempt turn',
    'Run for turn',
    'Ran operation',
    'Operation for turn',
    'Invoked delegation',
    'Delegation operation',
    'Recorded tool effect',
    'File lock request',
    'Delivery failed',
    'Failure pickup turn',
    'Report pickup turn',
    'Required synthesis input',
    'Produced output',
    'Produced report',
    'Report for task',
    'Sent during attempt',
    'Started this conversation',
    'Observed native child',
    'Observed under harness',
])
const previousEdges = new Set([
    'Previous attempt',
    'Continued run',
])

export const workspaceAgentGraphCanExpand = (node: AgentsGraphNode): boolean =>
    node.kind === 'harness' || node.kind === 'agent' || workKinds.has(node.kind)

export const visibleWorkspaceAgentsGraph = (
    graph: AgentsGraph,
    expandedAgents: ReadonlySet<string>,
    expandedWork: ReadonlySet<string>,
): AgentsGraph => {
    const nodes = new Map(
        graph.nodes.map(node => [node.id, node]),
    )
    const outgoing = new Map<string, AgentsGraphEdge[]>()
    const incoming = new Map<string, AgentsGraphEdge[]>()

    for (const edge of graph.edges) {
        const leaving = outgoing.get(edge.from) ?? []
        const entering = incoming.get(edge.to) ?? []
        leaving.push(edge)
        entering.push(edge)
        outgoing.set(edge.from, leaving)
        incoming.set(edge.to, entering)
    }

    const visible = new Set(
        graph.nodes.filter(
            node =>
                (node.kind === 'conversation' && Boolean(node.modelConfiguration))
                || (node.kind === 'harness' && (node.connected || expandedAgents.has(node.id)))
                || (node.kind === 'agent' && (node.active === true || expandedAgents.has(node.id))),
        ).map(node => node.id),
    )
    const hierarchy = new Map<string, AgentsGraphEdge>()
    const work = new Set<string>()
    const attach = (
        from: string,
        to: string,
        label: string,
    ): void => {
        visible.add(to)

        if (!hierarchy.has(to))
            hierarchy.set(
                to,
                {
                    id: JSON.stringify([from, to, label]),
                    from,
                    to,
                    label,
                    lineage: true,
                },
            )
    }

    const owners = graph.edges.filter(edge => edge.label === 'Runs on harness' || edge.label === 'Worker history')

    for (const edge of owners) {
        if (visible.has(edge.to))
            visible.add(edge.from)

        if (
            visible.has(edge.from)
            && expandedAgents.has(edge.from)
        )
            visible.add(edge.to)
    }

    for (const edge of graph.edges)
        if (
            (edge.label === 'Spawned helper' || edge.label === 'Connected harness' || edge.label === 'Active harness')
            && visible.has(edge.from)
            && visible.has(edge.to)
        )
            hierarchy.set(edge.to, edge)

    for (const edge of owners)
        if (
            visible.has(edge.from)
            && visible.has(edge.to)
        )
            attach(
                edge.from,
                edge.to,
                edge.label,
            )

    for (const agent of [...visible]) {
        if (
            !expandedAgents.has(agent)
            || nodes.get(agent)?.kind !== 'agent'
        )
            continue

        const related = [
            ...(outgoing.get(agent) ?? []).map(
                edge => ({
                    id: edge.to,
                    label: edge.label,
                }),
            ),
            ...(incoming.get(agent) ?? []).filter(edge => edge.label === 'Assigned to').map(
                edge => ({
                    id: edge.from,
                    label: 'Assigned work',
                }),
            ),
        ]

        for (const item of related) {
            const detail = nodes.get(item.id)

            if (
                !detail
                || (!workKinds.has(detail.kind) && detail.kind !== 'message' && detail.kind !== 'report' && detail.kind !== 'native-agent')
            )
                continue

            const parent = (incoming.get(detail.id) ?? []).find(
                edge =>
                    (detail.kind === 'attempt' && edge.label === 'Attempt for task')
                    || (detail.kind === 'run' && edge.label === 'Run for turn'),
            )
            const id = parent?.from ?? detail.id
            attach(
                agent,
                id,
                parent ? 'Executed work' : item.label,
            )
            work.add(id)
        }
    }

    for (const id of work) {
        if (
            !expandedWork.has(id)
            && nodes.get(id)?.kind !== 'native-agent'
        )
            continue

        const pending = [id]
        const seen = new Set(pending)

        for (const current of pending) {
            const children = [
                ...(outgoing.get(current) ?? []).filter(edge => traceEdges.has(edge.label)),
                ...(incoming.get(current) ?? []).filter(edge => previousEdges.has(edge.label)).map(
                    edge => ({
                        ...edge,
                        from: edge.to,
                        to: edge.from,
                    }),
                ),
            ]

            for (const child of children) {
                if (
                    seen.has(child.to)
                    || work.has(child.to)
                )
                    continue

                seen.add(child.to)
                pending.push(child.to)
                attach(
                    current,
                    child.to,
                    child.label,
                )
            }
        }
    }

    const edges = [...hierarchy.values()]
    const links = new Set(
        edges.map(edge => JSON.stringify([edge.from, edge.to, edge.label])),
    )

    for (const edge of graph.edges) {
        const id = JSON.stringify([edge.from, edge.to, edge.label])

        if (
            visible.has(edge.from)
            && visible.has(edge.to)
            && !links.has(id)
        )
            edges.push({
                ...edge,
                lineage: false,
            })
    }

    return {
        nodes: graph.nodes.filter(node => visible.has(node.id)).map(
            node => node.kind === 'agent'
                && !expandedAgents.has(node.id)
                ? {
                    ...node,
                    history: undefined,
                }
                : node,
        ),
        edges,
    }
}
