import { lixpiPalette } from './lixpi.ts'

// Upstream One Dark Pro Flat Mariana, revision 3811dee855519f81d12102f054024f432942e8cc.
// Copyright Mohammad Yaghobi and Binaryify. See LICENSE and LICENSE.OneDarkPro.txt.
export const marianaPalette = {
    charcoal: '#282c34',
    silverBlue: '#abb2bf',
    paleBlueGray: '#c7ccd6',
    deepCharcoal: '#21252b',
    graphiteBlue: '#2c313c',
    charcoalBlue: '#2c313a',
    blueGray38: '#67769660',
    paleSilver: '#d7dae0',
    ashGray: '#969aa4',
    mistBlue: '#9da5b4',
    slateGray: '#6b717d',
    stormGray: '#636b78',
    midnightGray: '#23252c',
    slateBlue: '#3e4452',
    gunmetal: '#343a45',
    steelGray: '#404754',
    deepGraphite: '#30333d',
    smokeBlue38: '#4e566660',
    denimGray50: '#5a637580',
    dustyBlue50: '#747d9180',
    skyBlue: '#61afef',
    apricot: '#d19a66',
    orchid: '#c678dd',
    turquoise: '#56b6c2',
    azure: '#4aa5f0',
    electricBlue: '#4dc4ff',
    aqua: '#4cd1e0',
    pistachio: '#a5e075',
    tangerine: '#f0a45d',
    coralRed: '#ff616e',
    electricPurple: '#de73ff',
    pearlGray: '#e6e6e6',
    white44: '#ffffff70',
    sageGreen: '#a3ce9e',
    amber: '#fab763',
    salmon: '#ee6a6f',
    mauve: '#c594c5',
    coralOrange: '#fa8763',
    seaGreen: '#5fb3b3',
    cornflowerBlue: '#6699cc',
} as const

// Canvas overlays need concrete colors for both CSS and the GPU renderer.
export const marianaSelectionPalette = {
    skyBlue65: `${marianaPalette.skyBlue}a6`,
    skyBlue12: `${marianaPalette.skyBlue}1f`,
    skyBlue50: `${marianaPalette.skyBlue}80`,
    skyBlue08: `${marianaPalette.skyBlue}14`,
} as const

// The texture runs from the thin tail to the rounded head.
export const marianaSpinnerColors = [
    marianaPalette.tangerine,
    '#fa963e',
    '#f39c45',
    '#e4a253',
    '#c8a065',
    '#a2ae68',
    '#89a965',
    lixpiPalette.lightFernSage,
    lixpiPalette.fernSage,
] as const

// Additional inks for the web application's shadows.
export const marianaShadowPalette = {
    black14: 'rgb(0 0 0 / 14%)',
    black16: 'rgb(0 0 0 / 16%)',
    black32: lixpiPalette.black32,
} as const

// Additional inks for the web application's scrollbar track and dragged thumb.
export const marianaScrollbarPalette = {
    white04: 'rgb(255 255 255 / 4%)',
    silverBlue70: 'rgb(171 178 191 / 70%)',
    silverBlue85: 'rgb(171 178 191 / 85%)',
} as const
