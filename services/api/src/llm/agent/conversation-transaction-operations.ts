import {
    type TransactOperation,
} from '@lixpi/dynamodb-service'

const operationKey = (operation: TransactOperation): string => {
    const source = operation.type === 'put'
        && typeof operation.item.pk === 'string'
        && typeof operation.item.sk === 'string'
        ? {
            pk: operation.item.pk,
            sk: operation.item.sk,
        }
        : operation.type === 'put'
            ? operation.item
            : operation.key
    const entries = Object.entries(source)
        .sort(([left], [right]) => left.localeCompare(right))

    return `${operation.tableName}#${JSON.stringify(entries)}`
}

const namespaceCondition = (
    conditionExpression: string,
    namesInput: Record<string, string>,
    valuesInput: Record<string, unknown>,
    occupiedNames: Record<string, string>,
    occupiedValues: Record<string, unknown>,
) => {
    const namesUsed = new Set(
        Object.keys(occupiedNames),
    )
    const valuesUsed = new Set(
        Object.keys(occupiedValues),
    )
    const names = Object.entries(namesInput).map(([name, value], index) => {
        let replacement = `#__merge_${namesUsed.size}_${index}`

        while (namesUsed.has(replacement))
            replacement += '_'

        namesUsed.add(replacement)

        return [name, replacement, value] as const
    })
    const values = Object.entries(valuesInput).map(([name, value], index) => {
        let replacement = `:__merge_${valuesUsed.size}_${index}`

        while (valuesUsed.has(replacement))
            replacement += '_'

        valuesUsed.add(replacement)

        return [name, replacement, value] as const
    })
    const expression = conditionExpression.replace(
        /#[A-Za-z0-9_]+|:[A-Za-z0-9_]+/gu,
        token =>
            names.find(([name]) => name === token)?.[1]
            ?? values.find(([name]) => name === token)?.[1]
            ?? token,
    )

    return {
        expression,
        names: Object.fromEntries(
            names.map(([, replacement, value]) => [replacement, value]),
        ),
        values: Object.fromEntries(
            values.map(([, replacement, value]) => [replacement, value]),
        ),
    }
}

const mergeChecks = (
    left: Extract<TransactOperation, { type: 'check' }>,
    right: Extract<TransactOperation, { type: 'check' }>,
): Extract<TransactOperation, { type: 'check' }> => {
    const leftNames = left.expressionAttributeNames ?? {}
    const leftValues = left.expressionAttributeValues ?? {}
    const rightNames = right.expressionAttributeNames ?? {}
    const rightValues = right.expressionAttributeValues ?? {}
    const condition = namespaceCondition(
        right.conditionExpression,
        rightNames,
        rightValues,
        leftNames,
        leftValues,
    )

    return {
        ...left,
        conditionExpression: `(${left.conditionExpression}) AND (${condition.expression})`,
        expressionAttributeNames: {
            ...leftNames,
            ...condition.names,
        },
        expressionAttributeValues: {
            ...leftValues,
            ...condition.values,
        },
    }
}

const mergeCheckIntoWrite = (
    write: Exclude<TransactOperation, { type: 'check' }>,
    check: Extract<TransactOperation, { type: 'check' }>,
): Exclude<TransactOperation, { type: 'check' }> => {
    const existingCondition = write.conditionExpression

    if (!existingCondition) {
        const names = write.expressionAttributeNames ?? {}
        const values = write.expressionAttributeValues ?? {}
        const condition = namespaceCondition(
            check.conditionExpression,
            check.expressionAttributeNames ?? {},
            check.expressionAttributeValues ?? {},
            names,
            values,
        )

        return {
            ...write,
            conditionExpression: condition.expression,
            expressionAttributeNames: {
                ...names,
                ...condition.names,
            },
            expressionAttributeValues: {
                ...values,
                ...condition.values,
            },
        }
    }

    const merged = mergeChecks(
        {
            type: 'check',
            tableName: write.tableName,
            key: write.type === 'put' ? {
                pk: write.item.pk,
                sk: write.item.sk,
            } : write.key,
            conditionExpression: existingCondition,
            expressionAttributeNames: write.expressionAttributeNames,
            expressionAttributeValues: write.expressionAttributeValues,
        },
        check,
    )

    return {
        ...write,
        conditionExpression: merged.conditionExpression,
        expressionAttributeNames: merged.expressionAttributeNames,
        expressionAttributeValues: merged.expressionAttributeValues,
    }
}

// DynamoDB transactions allow one operation per item. Keep every distinct
// predicate by AND-ing checks on the same key, and fold checks into a write's
// condition when both target that item.
export const mergeConversationTransactionOperations = (operations: TransactOperation[]): TransactOperation[] => {
    const merged = new Map<string, TransactOperation>()

    for (const operation of operations) {
        const key = operationKey(operation)
        const existing = merged.get(key)

        if (!existing) {
            merged.set(key, operation)

            continue
        }

        if (
            existing.type === 'check'
            && operation.type === 'check'
        ) {
            merged.set(
                key,
                mergeChecks(existing, operation),
            )

            continue
        }

        if (existing.type === 'check') {
            merged.set(
                key,
                mergeCheckIntoWrite(operation, existing),
            )

            continue
        }

        if (operation.type === 'check') {
            merged.set(
                key,
                mergeCheckIntoWrite(existing, operation),
            )

            continue
        }

        throw new Error('CONVERSATION_TRANSACTION_OPERATION_CONFLICT')
    }

    return [...merged.values()]
}
