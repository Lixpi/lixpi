import {
    Fragment,
    type Node as ProseMirrorNode,
} from 'prosemirror-model'
import {
    PluginKey,
    TextSelection,
    type Command,
    type Transaction,
} from 'prosemirror-state'
import { PLAIN_LIST_ITEM_TYPE } from '../../../shared/nested-list.ts'
import { findNestedListEntry } from './commands.ts'

export type NestedListBlockStyle =
    | { type: 'paragraph' }
    | {
        type: 'heading'
        level: 1 | 2 | 3
    }
    | { type: 'bullet_list' }

const newPlainItem = (
    state: Parameters<Command>[0],
    paragraph?: ProseMirrorNode,
): ProseMirrorNode =>
    state.schema.nodes.list_item.create(
        {
            entryId: crypto.randomUUID(),
            itemType: PLAIN_LIST_ITEM_TYPE,
            data: null,
            tagIds: [],
        },
        paragraph ?? state.schema.nodes.paragraph.create({ entryId: crypto.randomUUID() }),
    )

const newBlock = (
    state: Parameters<Command>[0],
    style: NestedListBlockStyle,
): ProseMirrorNode => {
    if (style.type === 'bullet_list')
        return state.schema.nodes.bullet_list.create(
            { entryId: crypto.randomUUID() },
            newPlainItem(state),
        )

    return state.schema.nodes[style.type].create({
        entryId: crypto.randomUUID(),
        ...(style.type === 'heading' ? { level: style.level } : {}),
    })
}

const selectInserted = (
    tr: Transaction,
    pos: number,
    type: string,
): void => {
    const offset = type === 'bullet_list'
        ? 3
        : type === 'list_item'
            ? 2
            : 1
    tr.setSelection(
        TextSelection.near(
            tr.doc.resolve(pos + offset),
        ),
    )
}

const listSplitTransactionKey = new PluginKey('nestedListSplit')

// Lets the boundary guard tell a requested list split from an accidental one.
export const isNestedListSplitTransaction = (transaction: Transaction): boolean => transaction.getMeta(listSplitTransactionKey) === true

export const nestedListInsertionPoint = (
    doc: ProseMirrorNode,
    entryId: string,
    before = false,
) => {
    const entry = findNestedListEntry(doc, entryId)

    if (!entry)
        return undefined

    const at = doc.resolve(entry.pos)
    const isItem = entry.node.type.name === 'list_item'

    if (
        !isItem
        && !['paragraph', 'heading'].includes(entry.node.type.name)
    )
        return undefined

    // An empty section can append its first body block after the title.
    if (
        ['list_item', 'section'].includes(at.parent.type.name)
        && at.index() === 0
        && (at.parent.type.name !== 'section' || before || at.parent.childCount > 1)
    )
        return undefined

    return {
        at,
        isItem,
        index: at.index() + (before ? 0 : 1),
        boundary: before ? entry.pos : entry.pos + entry.node.nodeSize,
    }
}

// Text between rows splits the list into two groups of siblings.
export const insertNestedListBlockAfter = (
    entryId: string,
    style: NestedListBlockStyle,
    before = false,
): Command =>
(state, dispatch) => {
    const point = nestedListInsertionPoint(
        state.doc,
        entryId,
        before,
    )

    if (!point)
        return false

    const {
        at,
        isItem,
        index,
        boundary,
    } = point

    if (
        !isItem
        || style.type === 'bullet_list'
    ) {
        const inserted = isItem
            ? newPlainItem(state)
            : newBlock(state, style)

        if (!at.parent.canReplace(
            index,
            index,
            Fragment.from(inserted),
        ))
            return false

        if (dispatch) {
            const tr = state.tr.insert(boundary, inserted)
            selectInserted(
                tr,
                boundary,
                inserted.type.name,
            )
            dispatch(
                tr.scrollIntoView(),
            )
        }

        return true
    }

    const list = at.parent
    const container = at.node(-1)
    const listIndex = at.index(-1)
    const inserted = newBlock(state, style)
    const splits = index > 0 && index < list.childCount

    if (splits) {
        if (!container.canReplace(
            listIndex,
            listIndex + 1,
            Fragment.fromArray([list, inserted, list]),
        ))
            return false
    } else {
        const insertIndex = listIndex + (index === 0 ? 0 : 1)

        if (!container.canReplace(
            insertIndex,
            insertIndex,
            Fragment.from(inserted),
        ))
            return false
    }

    if (dispatch) {
        const tr = state.tr
        let pos = index === 0 ? at.before() : at.after()

        if (splits) {
            // The leading list keeps its ID and every row keeps its own.
            tr.split(
                boundary,
                1,
                [{
                    type: list.type,
                    attrs: {
                        ...list.attrs,
                        entryId: crypto.randomUUID(),
                    },
                }],
            )
            tr.setMeta(listSplitTransactionKey, true)
            pos = boundary + 1
        }

        tr.insert(pos, inserted)
        selectInserted(
            tr,
            pos,
            inserted.type.name,
        )
        dispatch(
            tr.scrollIntoView(),
        )
    }

    return true
}

export const changeNestedListBlockStyle = (
    entryId: string,
    style: NestedListBlockStyle,
): Command =>
(state, dispatch) => {
    const entry = findNestedListEntry(state.doc, entryId)

    if (
        !entry
        || (entry.node.type.name !== 'paragraph' && entry.node.type.name !== 'heading')
    )
        return false

    const at = state.doc.resolve(entry.pos)

    if (
        ['list_item', 'section'].includes(at.parent.type.name)
        && at.index() === 0
    )
        return false

    if (style.type === 'bullet_list') {
        const paragraph = state.schema.nodes.paragraph.create(
            {
                entryId: entryId,
                bold: entry.node.attrs.bold,
            },
            entry.node.content,
        )
        const list = state.schema.nodes.bullet_list.create(
            { entryId: crypto.randomUUID() },
            newPlainItem(state, paragraph),
        )

        if (!at.parent.canReplace(
            at.index(),
            at.index() + 1,
            Fragment.from(list),
        ))
            return false

        if (dispatch) {
            const tr = state.tr.replaceWith(
                entry.pos,
                entry.pos + entry.node.nodeSize,
                list,
            )
            selectInserted(
                tr,
                entry.pos,
                'bullet_list',
            )
            dispatch(
                tr.scrollIntoView(),
            )
        }

        return true
    }

    if (dispatch)
        dispatch(
            state.tr.setNodeMarkup(
                entry.pos,
                state.schema.nodes[style.type],
                {
                    entryId,
                    bold: entry.node.attrs.bold,
                    ...(style.type === 'heading' ? { level: style.level } : {}),
                },
            ).scrollIntoView(),
        )

    return true
}

export const toggleNestedListBlockBold = (entryId: string): Command =>
(state, dispatch) => {
    const entry = findNestedListEntry(state.doc, entryId)

    if (!entry)
        return false

    const isItem = entry.node.type.name === 'list_item'
    const block = isItem ? entry.node.firstChild : entry.node

    if (
        !block
        || (block.type.name !== 'paragraph' && block.type.name !== 'heading')
    )
        return false

    if (dispatch)
        dispatch(
            state.tr.setNodeMarkup(
                entry.pos + (isItem ? 1 : 0),
                undefined,
                {
                    ...block.attrs,
                    bold: !block.attrs.bold,
                },
            ).scrollIntoView(),
        )

    return true
}
