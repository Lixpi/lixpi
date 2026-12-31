import {
    type ComponentTheme,
} from '../template/components.ts'
import { controlValues } from './controls.ts'
import { panelValues } from './panels.ts'
import { contentValues } from './content.ts'

// Each preset owns its copy so assigning semantic colors cannot mutate another theme.
export const createSharedComponentValues = (): ComponentTheme =>
    structuredClone({
        ...controlValues,
        ...panelValues,
        ...contentValues,
    })
