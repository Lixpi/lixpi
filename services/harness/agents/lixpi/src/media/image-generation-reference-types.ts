export type ImageGenerationReferenceRole =
    | 'capability-reference'
    | 'edit-target'
    | 'edit-target-identity'
    | 'source-reference'
    | 'original-source'
    | 'face-crop'
    | 'body-outfit-crop'
    | 'canonical-anchor'
    | 'adjacent-angle'
    | 'opposite-angle'
    | 'prop-crop'
    | 'pose-reference'
    | 'structure-reference'

export type ImageGenerationReference = {
    url: string
    role: ImageGenerationReferenceRole
    fileName: string
}

export type ResolvedImageGenerationReference = ImageGenerationReference & {
    bytes: Buffer
    dataUrl: string
    mediaType: string
    byteLength: number
    sha256: string
}
