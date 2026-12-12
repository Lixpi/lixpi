import {
    createGradientSeparator,
    type GradientSeparatorConfig,
} from '@lixpi/ui-kit/components/gradient-separator'
import { UiExample } from '../ui-example.ts'

export const createExample = (host: HTMLElement): UiExample => {
    const example = new UiExample(
        host,
        'The shared separator fades at both ends. The default specimens use the same theme color and fade as navigation and chat resize rails. Adjust the configurable specimen using the parameters.',
    )
    const horizontal = createGradientSeparator()
    const vertical = createGradientSeparator({
        direction: 'vertical',
        length: '160px',
    })
    example.specimen('Horizontal default', horizontal.element)
    example.specimen('Vertical default', vertical.element)
    example.own(() => horizontal.destroy())
    example.own(() => vertical.destroy())

    let config: GradientSeparatorConfig = {
        direction: 'horizontal',
        length: '240px',
        thickness: '2px',
    }
    let separator = createGradientSeparator(config)
    const specimen = example.specimen('Configurable separator', separator.element)
    const rebuild = (): void => {
        separator.destroy()
        separator = createGradientSeparator(config)
        specimen.append(separator.element)
    }
    example.own(() => separator.destroy())
    example.frame.select(
        'Direction',
        config.direction!,
        {
            horizontal: 'Horizontal',
            vertical: 'Vertical',
        },
        value => {
            config = {
                ...config,
                direction: value as GradientSeparatorConfig['direction'],
            }
            rebuild()
        },
    )

    for (const field of ['length', 'thickness', 'color', 'startColor', 'endColor', 'background'] as const)
        example.frame.text(
            field,
            config[field] ?? '',
            value => {
                config = {
                    ...config,
                    [field]: value || undefined,
                }
                rebuild()
            },
        )

    example.frame.code(
        () => [
            "import { createGradientSeparator } from '@lixpi/ui-kit/components/gradient-separator'",
            "import '@lixpi/ui-kit/styles/gradient-separator'",
            '',
            `const separator = createGradientSeparator(${JSON.stringify(
                config,
                null,
                4,
            )})`,
            'container.append(separator.element)',
            '// On disposal: separator.destroy()',
        ].join('\n'),
    )

    return example
}
