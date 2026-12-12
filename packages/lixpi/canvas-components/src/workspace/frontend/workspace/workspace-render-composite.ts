import domtoimage from 'dom-to-image-more'

// The Pixi surface is excluded before DOM cloning because its drawing buffer
// may be unavailable. Its explicitly extracted image is inserted into the
// cloned layer at the same stacking position before rasterization.
export const compositeWorkspaceRender = async (
    pane: HTMLElement,
    drawing: HTMLCanvasElement,
    width: number,
    height: number,
): Promise<Blob> => {
    const layer = pane.querySelector<HTMLElement>('.workspace-canvas-media-layer .canvas-engine-pane')
    const source = layer?.querySelector<HTMLCanvasElement>('canvas')

    if (
        !layer
        || !source
        || source.parentElement !== layer
    )
        throw new Error('CANVAS_RENDER_UNAVAILABLE')

    const sourceIndex = Array.from(layer.childNodes).indexOf(source)
    const imageData = drawing.toDataURL('image/png')
    const computed = pane.ownerDocument.defaultView!.getComputedStyle(source)
    const imageStyle = {
        display: computed.display,
        width: computed.width,
        height: computed.height,
        position: computed.position,
        left: computed.left,
        top: computed.top,
        opacity: computed.opacity,
        transform: computed.transform,
        transformOrigin: computed.transformOrigin,
        zIndex: computed.zIndex,
    }
    let resourceFailure = false
    const blob = await domtoimage.toBlob(
        pane,
        {
            width,
            height,
            pixelRatio: 1,
            filter: node => node !== source,
            onImageError: () => void (resourceFailure = true),
            onclone: clone => {
                const clonedLayer = (clone as HTMLElement).querySelector('.workspace-canvas-media-layer .canvas-engine-pane')

                if (!clonedLayer)
                    throw new Error('CANVAS_RENDER_UNAVAILABLE')

                const image = pane.ownerDocument.createElement('img')
                image.src = imageData
                Object.assign(image.style, imageStyle)
                const next = clonedLayer.childNodes[sourceIndex]

                if (next)
                    next.before(image)
                else
                    clonedLayer.append(image)
            },
        },
    )

    if (
        !blob
        || resourceFailure
    )
        throw new Error('CANVAS_RENDER_INPUT_UNAVAILABLE')

    return blob
}
