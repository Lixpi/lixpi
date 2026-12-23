export type ChartExampleDetail = {
    description: string
    useCases: string[]
    instructions: string
    columns: string[]
    rows: (string | number | null)[][]
}

// Guidance shared by every example of one family.
export type ChartExampleProfile = {
    uses: string[]
    // Supported chart kind that accepts the family's tables without changes.
    kind?: string
    // How to reach a supported chart when none accepts the table.
    adapt?: string
}

export type ChartExampleNotes = {
    about: string
    data: string
    columns: string[]
    rows: ChartExampleDetail['rows']
    uses?: string[]
    kind?: string
    // What the supported chart kind leaves out of the Apache example.
    omits?: string
    adapt?: string
}

// An example's own choice wins over its family: `kind` replaces a family's
// `adapt` text, and `adapt` replaces a family's `kind`.
const describeSupport = (
    profile: ChartExampleProfile,
    notes: ChartExampleNotes,
): string => {
    const kind = notes.kind ?? (notes.adapt ? undefined : profile.kind)

    if (kind) {
        const support = `This table works as written with the "${kind}" chart kind.`

        return notes.omits ? `${support} That kind does not provide ${notes.omits}.` : support
    }

    const adapt = notes.adapt ?? profile.adapt

    if (!adapt)
        throw new Error('A chart example needs a supported chart kind or a way to adapt its table.')

    return `No supported chart kind draws this table as written. ${adapt}`
}

export const describeExamples = (
    profile: ChartExampleProfile,
    examples: Record<string, ChartExampleNotes>,
): Record<string, ChartExampleDetail> =>
    Object.fromEntries(
        Object.entries(examples).map(
            ([id, notes]) => [
                id,
                {
                    description: notes.about,
                    useCases: [...(notes.uses ?? profile.uses)],
                    instructions: `${notes.data} ${describeSupport(profile, notes)}`,
                    columns: notes.columns,
                    rows: notes.rows,
                },
            ],
        ),
    )

// Rounds computed samples so the table stays readable. The fallback turns a
// rounded negative zero into zero.
export const round = (
    value: number,
    digits = 2,
): number => Number(
    value.toFixed(digits),
) || 0

export const range = <T>(
    count: number,
    read: (index: number) => T,
): T[] => Array.from({ length: count }, (_, index) => read(index))
