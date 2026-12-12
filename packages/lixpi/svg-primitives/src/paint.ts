// Use the source alpha as a stencil so callers can change the SVG's fill
// without parsing vendor markup into the host document.
export const createPaintedSvg = (options: {
    document: Document
    url: string
    label: string
    fill: string
    size: number
}): SVGSVGElement => {
    const ns = 'http://www.w3.org/2000/svg'
    const svg = options.document.createElementNS(ns, 'svg')
    const mask = options.document.createElementNS(ns, 'mask')
    const image = options.document.createElementNS(ns, 'image')
    const paint = options.document.createElementNS(ns, 'rect')
    mask.id = `svg-mask-${crypto.randomUUID()}`
    mask.style.maskType = 'alpha'

    for (const element of [image, paint]) {
        element.setAttribute('width', '100%')
        element.setAttribute('height', '100%')
    }

    image.setAttribute('href', options.url)
    paint.setAttribute('mask', `url(#${mask.id})`)
    mask.append(image)
    svg.setAttribute('role', 'img')
    svg.setAttribute('aria-label', options.label)
    svg.setAttribute('fill', options.fill)
    svg.setAttribute(
        'width',
        String(options.size),
    )
    svg.setAttribute(
        'height',
        String(options.size),
    )
    svg.append(mask, paint)

    return svg
}
