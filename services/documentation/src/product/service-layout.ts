import { createCanvasSidePorts } from '@lixpi/canvas-engine/shared'

// The first layout reserves a provisional footprint until the mounted cards report their sizes.
export const serviceCardDimensions = {
    width: 284,
    height: 124,
} as const

export const serviceCardGap = {
    column: 120,
    row: 92,
} as const

type ServiceCell = {
    column: number
    row: number
}

type ServiceCardPlacement = {
    id: string
    grid?: ServiceCell
    position?: {
        x: number
        y: number
    }
    width?: number
}

export const serviceCardPosition = (
    cell: ServiceCell,
    heights: ReadonlyMap<number, number> = new Map(),
    height: number = serviceCardDimensions.height,
) => {
    const rowHeight = (index: number) => heights.get(index) ?? serviceCardDimensions.height
    const row = Math.floor(cell.row)
    let center = row * (serviceCardDimensions.height + serviceCardGap.row) + rowHeight(row) / 2

    for (const [index, measured] of heights)
        if (index < row)
            center += measured - serviceCardDimensions.height

    // A branch between two rows stays halfway between their centers.
    const pitch = (rowHeight(row) + rowHeight(row + 1)) / 2 + serviceCardGap.row

    return {
        x: cell.column * (serviceCardDimensions.width + serviceCardGap.column),
        y: center + (cell.row - row) * pitch - height / 2,
    }
}

// The tallest card sets each row's clearance. Shorter neighbors keep their
// natural height and share its center line for straight horizontal connections.
export const layoutServiceCards = (
    items: readonly ServiceCardPlacement[],
    heights: ReadonlyMap<string, number> = new Map(),
) => {
    const rows = new Map<number, number>()
    const frames = items.map(item => {
        const dimensions = {
            width: item.width ?? serviceCardDimensions.width,
            height: heights.get(item.id) ?? serviceCardDimensions.height,
        }

        if (item.grid) {
            const { row } = item.grid

            for (const index of [Math.floor(row), Math.ceil(row)])
                rows.set(
                    index,
                    Math.max(rows.get(index) ?? 0, dimensions.height),
                )
        }

        return {
            item,
            dimensions,
        }
    })

    return new Map(
        frames.map(
            ({
                item,
                dimensions,
            }) => [
                item.id,
                {
                    position: item.grid
                        ? serviceCardPosition(
                            item.grid,
                            rows,
                            dimensions.height,
                        )
                        : item.position ?? {
                            x: 0,
                            y: 0,
                        },
                    dimensions,
                    ports: createCanvasSidePorts(dimensions),
                },
            ],
        ),
    )
}
