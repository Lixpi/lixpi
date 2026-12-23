// The gallery scrolls inside its own container, where only scrollMargin starts
// loading early. Browsers without it load once a tile becomes visible.
const nearViewport = {
    rootMargin: '320px 0px',
    scrollMargin: '320px 0px',
}

// Calls back once, when the element comes near the visible area. The returned
// function stops waiting.
export const whenNearViewport = (
    element: Element,
    onNear: () => void,
): (() => void) => {
    if (typeof IntersectionObserver === 'undefined') {
        onNear()

        return () => undefined
    }

    const observer = new IntersectionObserver(
        entries => {
            if (!entries.some(entry => entry.isIntersecting))
                return

            observer.disconnect()
            onNear()
        },
        nearViewport,
    )
    observer.observe(element)

    return () => observer.disconnect()
}
