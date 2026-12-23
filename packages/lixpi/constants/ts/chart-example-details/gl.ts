import {
    describeExamples,
    range,
    round,
} from './detail.ts'

const labeledGrid = 'The "heatmap" kind can show the same grid from above once the x and y positions are text labels. No supported kind draws in 3D.'
const surfaceColumns = ['x', 'y', 'z']

const grid = (
    size: number,
    read: (
        x: number,
        y: number,
    ) => number,
): number[][] =>
    range(size * size, index => {
        const x = index % size
        const y = Math.floor(index / size)

        return [x, y, round(
            read(x, y),
        )]
    })

// Samples z = f(x, y) from -1 to 1 on both axes.
const heightSurface = (read: (
    x: number,
    y: number,
) => number): number[][] =>
    range(25, index => {
        const x = (index % 5) / 2 - 1
        const y = Math.floor(index / 5) / 2 - 1

        return [x, y, round(
            read(x, y),
            3,
        )]
    })

// Samples a parametric surface over u and v with four steps in each direction.
const parametricSurface = (
    endU: number,
    startV: number,
    endV: number,
    read: (
        u: number,
        v: number,
    ) => readonly [number, number, number],
): number[][] =>
    range(16, index => {
        const u = (index % 4) / 4 * endU
        const v = startV + Math.floor(index / 4) / 3 * (endV - startV)

        return [round(u), round(v), ...read(u, v).map(value => round(value, 3))]
    })
const parametricColumns = ['u', 'v', 'x', 'y', 'z']

export const barGlExampleDetails = describeExamples(
    {
        uses: ['Compare values over two categories', 'Show peaks across a grid', 'Present a small table in space'],
        adapt: labeledGrid,
    },
    {
        'bar3d-dataset': {
            about: 'Income is drawn as 3D columns over countries and years, read from a shared table with named columns.',
            uses: ['Compare countries across years', 'Reuse a named table in a 3D view'],
            data: 'Give one row per country and year and map the columns by name to the two floor axes and the height. Tall columns hide those behind them, so allow rotation.',
            columns: ['Year', 'Country', 'Income'],
            rows: [['1990', 'Japan', 29550], ['1990', 'Poland', 10088], ['1990', 'Turkey', 11400], ['2000', 'Japan', 32193], ['2000', 'Poland', 14732], ['2000', 'Turkey', 13862], ['2010', 'Japan', 35011], ['2010', 'Poland', 21328], ['2010', 'Turkey', 17240]],
            kind: 'heatmap',
            omits: 'columns in 3D and colors a flat grid by income',
        },
        'bar3d-global-population': {
            about: 'Thin columns rise from a flat world map, with height showing population at each position.',
            uses: ['Show where people concentrate', 'Compare the peaks of large cities'],
            data: 'Give longitude, latitude and population per grid point. State the size of a grid cell, because a coarser grid produces taller columns.',
            columns: ['Longitude', 'Latitude', 'Population (k)'],
            rows: [[77, 28.5, 16700], [121.5, 31, 13400], [-99, 19.5, 18200], [3.5, 6.5, 9800], [31, 30, 14100], [-46.5, -23.5, 17600]],
            adapt: 'Name the places and rank them with "bar". Neither maps nor 3D columns are available.',
        },
        'bar3d-myth': {
            about: 'A stylized landscape of closely packed 3D columns takes its shape and color from one height value per cell.',
            uses: ['Create an illustrative 3D cover image', 'Study lighting on many columns'],
            data: 'Give two grid positions and a height. The picture is mainly decorative, so do not expect readers to take exact values from it. The sample heights form a single hill.',
            columns: surfaceColumns,
            rows: grid(5, (x, y) => 8 - (x - 2) ** 2 - (y - 2) ** 2),
        },
        'bar3d-noise-modified-from-marpi-demo': {
            about: 'A block of columns moves with layered noise, and controls change the noise while it runs.',
            uses: ['Explore noise settings', 'Create a generative animation'],
            data: 'Give grid positions and a height for one moment. The Apache version computes a new grid for every frame. The sample uses waves in place of noise.',
            columns: surfaceColumns,
            rows: grid(5, (x, y) => 2 + Math.sin(x * 1.3) + Math.cos(y * 0.9 + x)),
        },
        'bar3d-punch-card': {
            about: 'Weekdays and hours span the floor and column height shows how many events fall in each slot.',
            uses: ['Show weekly activity peaks', 'Compare the profile of weekdays'],
            data: 'Give one count per weekday and hour, with zeros for quiet slots. Low columns hide behind high ones, so the flat version is better for reading values.',
            columns: ['Hour', 'Weekday', 'Events'],
            rows: [['10a', 'Monday', 5], ['2p', 'Monday', 9], ['6p', 'Monday', 6], ['10a', 'Wednesday', 7], ['2p', 'Wednesday', 14], ['6p', 'Wednesday', 5], ['10a', 'Friday', 4], ['2p', 'Friday', 10], ['6p', 'Friday', 2]],
            kind: 'heatmap',
            omits: 'height in 3D and uses color for the count',
        },
        'bar3d-simplex-noise': {
            about: 'Column heights come from simplex noise, which gives rolling hills without sharp jumps.',
            uses: ['Preview a generated terrain', 'Test how a 3D grid performs'],
            data: 'Give grid positions and one noise value per cell. Record the seed and scale if the terrain has to be reproduced. The sample is a smooth wave with a similar look.',
            columns: surfaceColumns,
            rows: grid(5, (x, y) => 1 + Math.sin(x / 1.5) * Math.cos(y / 1.5)),
        },
        'bar3d-voxelize-image': {
            about: 'The pixels of a picture become blocks in space, each keeping its color.',
            uses: ['Turn a logo or picture into blocks', 'Explain pixels and color channels'],
            data: 'Read the image into column, row, brightness and color per pixel after reducing it to a small size. Even 100 by 100 pixels give 10,000 blocks.',
            columns: ['Pixel column', 'Pixel row', 'Brightness', 'Color'],
            rows: [[0, 0, 0.21, '#23364a'], [1, 0, 0.48, '#6c7d86'], [2, 0, 0.86, '#e2dccb'], [0, 1, 0.33, '#4c5560'], [1, 1, 0.71, '#c4b092'], [2, 1, 0.92, '#f3ebdc']],
            adapt: 'Use text labels for the pixel positions and "heatmap" with brightness. Original colors are not available.',
        },
        'global-population-bar3d-on-globe': {
            about: 'Population columns stand outward from a rotating globe.',
            uses: ['Present population on a globe', 'Show peaks across continents'],
            data: 'Give longitude, latitude and population. Half of the data is always on the far side, so rotate the globe or add a flat view when places must be compared.',
            columns: ['Longitude', 'Latitude', 'Population (k)'],
            rows: [[106.8, -6.2, 10500], [139.7, 35.7, 13900], [-74, 40.7, 8300], [72.9, 19.1, 12400], [36.8, -1.3, 4400]],
            adapt: 'Name the places and rank them with "bar". A globe is not available.',
        },
        'image-to-bar3d': {
            about: 'A picture is rebuilt as a field of columns, where bright pixels stand taller than dark ones.',
            uses: ['Make a relief from a photo', 'Show brightness as height'],
            data: 'Give pixel column, pixel row and brightness from 0 to 1. Reduce the picture first and average the pixels in each block. The sample is a dark patch with a bright center.',
            columns: ['Pixel column', 'Pixel row', 'Brightness'],
            rows: grid(5, (x, y) => 1 / (1 + (x - 2) ** 2 + (y - 2) ** 2)),
        },
        'metal-bar3d': {
            about: 'A noise field of columns uses a metallic material with roughness and environment light.',
            uses: ['Render a realistic cover image', 'Compare material settings'],
            data: 'Give grid positions and heights. Reflections change with the viewing angle and carry no data. The sample is a ripple around one corner.',
            columns: surfaceColumns,
            rows: grid(5, (x, y) => 2 + Math.cos(Math.hypot(x, y) * 1.2)),
        },
        'stacked-bar3d': {
            about: 'Several layers of columns are stacked on each other in every cell of a grid.',
            uses: ['Show parts of a total over two categories', 'Compare layered amounts on a grid'],
            data: 'Give two categories, a layer and an amount per row, all non-negative. Upper layers have no common base, so compare totals and not layers.',
            columns: ['Quarter', 'Region', 'Product', 'Units'],
            rows: [['Q1', 'North', 'Basic', 12], ['Q1', 'North', 'Plus', 7], ['Q1', 'South', 'Basic', 9], ['Q1', 'South', 'Plus', 11], ['Q2', 'North', 'Basic', 14], ['Q2', 'North', 'Plus', 10], ['Q2', 'South', 'Basic', 8], ['Q2', 'South', 'Plus', 15]],
            adapt: 'Join quarter and region into one label, make each product a column and use "stackedBar".',
        },
        'transparent-bar3d': {
            about: 'See-through columns show weekly activity, so slots behind tall columns stay visible.',
            uses: ['Reduce hidden columns in a dense grid', 'Show activity by weekday and hour'],
            data: 'Give one count per weekday and hour. Overlapping transparent columns look darker, so do not read shade as a value.',
            columns: ['Hour', 'Weekday', 'Events'],
            rows: [['8a', 'Tuesday', 1], ['1p', 'Tuesday', 12], ['9p', 'Tuesday', 4], ['8a', 'Thursday', 3], ['1p', 'Thursday', 8], ['9p', 'Thursday', 7], ['8a', 'Sunday', 0], ['1p', 'Sunday', 3], ['9p', 'Sunday', 9]],
            kind: 'heatmap',
            omits: 'transparent 3D columns',
        },
    },
)

const texturedGlobe = 'The input is image textures and view settings and not a data table, so use an image asset. A globe is not available as a chart kind.'

export const globeExampleDetails = describeExamples(
    {
        uses: ['Present worldwide data on a globe', 'Introduce a global topic', 'Rotate to a region of interest'],
        adapt: texturedGlobe,
    },
    {
        'globe-echarts-gl-hello-world': {
            about: 'A textured Earth on a starry background is the smallest working ECharts GL scene.',
            data: 'Supply one image texture that covers longitude -180 to 180 and latitude -90 to 90. The table lists the settings of such a scene. Data layers are added separately.',
            columns: ['Setting', 'Value'],
            rows: [['Base texture', 'Earth image, 2:1 ratio'], ['Height texture', 'Terrain image, 2:1 ratio'], ['Displacement', 0.04], ['Shading', 'realistic']],
        },
        'globe-atmosphere': {
            about: 'A soft glow surrounds the globe to imitate the atmosphere.',
            uses: ['Give a globe a natural edge', 'Create a title image for a climate topic'],
            data: 'Supply the Earth texture and the glow settings. The glow has no scale and must not be read as air quality or temperature.',
            columns: ['Setting', 'Value'],
            rows: [['Atmosphere shown', 'yes'], ['Offset', 5], ['Glow power', 6], ['Inner glow power', 2]],
        },
        'globe-layers': {
            about: 'Clouds, night lights and similar images lie over the base texture as separate layers.',
            uses: ['Blend clouds with the Earth surface', 'Add night lights to a globe'],
            data: 'Give each layer an image with the same projection, a blend mode and its distance from the surface. All images must line up at the same longitude.',
            columns: ['Layer', 'Blend mode', 'Distance', 'Content'],
            rows: [['Base', 'surface', 0, 'Day image'], ['Lights', 'emission', 0, 'Night lights'], ['Clouds', 'overlay', 5, 'Cloud cover']],
        },
        'animating-contour-on-globe': {
            about: 'Contour lines computed from an elevation image sweep across a globe as an animated overlay.',
            uses: ['Show elevation levels on a globe', 'Animate a threshold through a surface'],
            data: 'Give an elevation grid by longitude and latitude and the contour levels. The motion moves the level and not time. These rows are samples of such a grid.',
            columns: ['Longitude', 'Latitude', 'Elevation (m)'],
            rows: [[86.9, 28, 8300], [90, 30, 4900], [-70, -32.6, 5900], [10, 46.5, 2600], [37.3, -3.1, 5200], [0, 20, 350]],
            adapt: 'Name the places and rank them with "bar". Contours and globes are not available.',
        },
        'globe-contour-paint': {
            about: 'Bands between elevation contours are painted onto the globe like a printed atlas.',
            uses: ['Show elevation classes worldwide', 'Create an atlas-style globe'],
            data: 'Give an elevation grid and the class limits. Each class covers values from its lower limit up to, but excluding, its upper limit. The table lists the classes and their colors.',
            columns: ['From (m)', 'To (m)', 'Color'],
            rows: [[0, 200, '#a8c58a'], [200, 1000, '#d6cf8e'], [1000, 3000, '#c79a5b'], [3000, 9000, '#8a5a3c']],
            adapt: 'Compute the share of land in each class and use "bar" or "donut".',
        },
        'globe-country-carousel': {
            about: 'The globe turns from country to country and highlights each one in sequence.',
            uses: ['Introduce a list of offices or markets', 'Run an unattended display'],
            data: 'Give the stops in viewing order with the coordinates the camera should face and the time to stay. Country outlines come from boundary data that matches the names.',
            columns: ['Order', 'Country', 'Longitude', 'Latitude', 'Stay (s)'],
            rows: [[1, 'Kenya', 37.9, 0.2, 3], [2, 'India', 79, 22, 3], [3, 'Japan', 138, 37, 3], [4, 'Chile', -71, -33, 3]],
            adapt: 'Compare a measure for these countries with "bar". The carousel is not available.',
        },
        'globe-displacement': {
            about: 'Mountains stand out physically because a height image pushes the surface of the globe outward.',
            uses: ['Show terrain on a globe', 'Exaggerate relief for teaching'],
            data: 'Supply a height image and a displacement scale. Relief is strongly exaggerated, because true mountains would be invisible at this size. State the exaggeration.',
            columns: ['Setting', 'Value'],
            rows: [['Height image', 'Grayscale, 2:1 ratio'], ['Displacement scale', 0.1], ['Displacement quality', 'ultra'], ['Shading', 'lambert']],
        },
        'globe-moon': {
            about: 'The globe is covered with images of the Moon and lit from one side to show its craters.',
            uses: ['Present a planet or moon', 'Demonstrate textures other than Earth'],
            data: 'Supply a color and a height image of the Moon in the same projection. Any coordinates placed on it have to be lunar ones, like these landing sites.',
            columns: ['Landing site', 'Longitude (°)', 'Latitude (°)', 'Year'],
            rows: [['Apollo 11', 23.47, 0.67, 1969], ['Apollo 12', -23.42, -3.01, 1969], ['Apollo 14', -17.47, -3.65, 1971], ['Apollo 15', 3.63, 26.13, 1971], ['Apollo 16', 15.5, -8.97, 1972], ['Apollo 17', 30.77, 20.19, 1972]],
            adapt: 'Use "scatter" with longitude and latitude for a flat plot of the sites. A textured globe is not available.',
        },
        'globe-with-echarts-surface': {
            about: 'A flat ECharts map is painted onto the globe, so its regions and dots stay interactive.',
            uses: ['Put an existing map on a globe', 'Combine shaded regions with a 3D view'],
            data: 'Give the region values for the flat map, which then becomes the texture. The flat map has to fill the full longitude and latitude range without margins.',
            columns: ['Country', 'Value'],
            rows: [['Norway', 62], ['Egypt', 41], ['Vietnam', 57], ['Peru', 36], ['Australia', 70]],
            kind: 'bar',
            omits: 'the map or globe',
        },
        'iron-globe': {
            about: 'The globe looks like cast iron, with a rough metallic surface and strong side light.',
            uses: ['Create a decorative globe', 'Compare metal and roughness settings'],
            data: 'Supply the textures and material values. The material is decoration, so use a plain surface when data layers must be read.',
            columns: ['Setting', 'Value'],
            rows: [['Metalness', 0.8], ['Roughness', 0.4], ['Main light intensity', 2], ['Ambient light intensity', 0.2]],
        },
    },
)

const surfaceAdaptation = 'Surfaces are not available. Turn x and y into text labels and use "heatmap" with the height, or plot one slice with "line".'
const shapeAdaptation = 'This is a shape and not a height over a plane, so no supported chart can replace it. Use an image asset, or plot one outline with "scatter".'

export const surfaceExampleDetails = describeExamples(
    {
        uses: ['Inspect a continuous function of two variables', 'Find peaks, valleys and saddles', 'Teach how a formula makes a shape'],
        adapt: shapeAdaptation,
    },
    {
        'simple-surface': {
            about: 'A colored mesh shows z as a function of x and y, with ridges and hollows formed by two sine waves.',
            data: 'Give z for every combination of x and y on an even grid, because a missing node tears the mesh. These rows sample z = sin(πx) · sin(πy).',
            columns: surfaceColumns,
            rows: heightSurface((x, y) => Math.sin(x * Math.PI) * Math.sin(y * Math.PI)),
            adapt: surfaceAdaptation,
        },
        'surface-wave': {
            about: 'A soft wave runs through a surface, with height colored from low to high.',
            uses: ['Show interference or ripples', 'Compare wave settings'],
            data: 'Give an even grid with one height per node, and sample at least a few points per wavelength. These rows sample z = sin(3x + 2y) / 2.',
            columns: surfaceColumns,
            rows: heightSurface((x, y) => Math.sin(3 * x + 2 * y) / 2),
            adapt: surfaceAdaptation,
        },
        'image-surface-sushuang': {
            about: 'A portrait is turned into a relief: the brightness of each pixel becomes the height of the surface.',
            uses: ['Make a relief from a picture', 'Explain images as grids of numbers'],
            data: 'Give pixel column, pixel row and brightness after shrinking the picture. Ask for permission before processing a photo of a person.',
            columns: ['Pixel column', 'Pixel row', 'Brightness'],
            rows: grid(4, (x, y) => (x + y) / 6),
            adapt: surfaceAdaptation,
        },
        'metal-surface': {
            about: 'A curved mesh has a metallic finish with reflections from its surroundings.',
            uses: ['Render a polished shape', 'Compare metal and roughness settings'],
            data: 'Give the mesh and its material settings. Reflections hide the color scale, so use this for appearance and not for reading values. These rows sample a bump, z = e^(-2(x² + y²)).',
            columns: surfaceColumns,
            rows: heightSurface((x, y) => Math.exp(-2 * (x ** 2 + y ** 2))),
            adapt: surfaceAdaptation,
        },
        'parametric-surface-rose': {
            about: 'A rose with curling petals is generated from equations in two parameters.',
            uses: ['Show a complex parametric form', 'Create a mathematical illustration'],
            data: 'Give u, v and the resulting x, y and z in even parameter steps. The formula defines the shape completely, so store the formula with the samples. These rows use a simple cup with eight waves in its rim as a stand-in for the petals.',
            columns: parametricColumns,
            rows: parametricSurface(
                2 * Math.PI,
                0,
                1,
                (u, v) => {
                    const radius = v * (1 + 0.2 * Math.sin(8 * u + 1))

                    return [radius * Math.cos(u), radius * Math.sin(u), v ** 2]
                },
            ),
        },
        'sphere-parametric-surface': {
            about: 'A sphere is built from two angles, which shows how a closed shape needs parameters instead of one height per position.',
            uses: ['Teach parametric surfaces', 'Start a custom closed shape'],
            data: 'Give u from 0 to 2π around the sphere and v from 0 to π from pole to pole. These rows sample x = sin v · sin u, y = sin v · cos u and z = cos v.',
            columns: parametricColumns,
            rows: parametricSurface(
                2 * Math.PI,
                0,
                Math.PI,
                (u, v) => [Math.sin(v) * Math.sin(u), Math.sin(v) * Math.cos(u), Math.cos(v)],
            ),
        },
        'surface-breather': {
            about: 'The breather surface folds into ribbed lobes that come from a well-known differential equation.',
            uses: ['Illustrate a surface of constant negative curvature', 'Test a mesh with tight folds'],
            data: 'Give u, v, x, y and z with fine steps where the ribs are narrow. These rows use the breather formula with its constant set to 0.4.',
            columns: parametricColumns,
            rows: parametricSurface(
                12,
                -20,
                20,
                (u, v) => {
                    const a = 0.4
                    const w = Math.sqrt(1 - a ** 2)
                    const base = a * ((w * Math.cosh(a * u)) ** 2 + (a * Math.sin(w * v)) ** 2)
                    const spread = 2 * w * Math.cosh(a * u) / base

                    return [
                        2 * (1 - a ** 2) * Math.cosh(a * u) * Math.sinh(a * u) / base - u,
                        spread * (-w * Math.cos(v) * Math.cos(w * v) - Math.sin(v) * Math.sin(w * v)),
                        spread * (-w * Math.sin(v) * Math.cos(w * v) + Math.cos(v) * Math.sin(w * v)),
                    ]
                },
            ),
        },
        'surface-golden-rose': {
            about: 'The generated rose is rendered in gold with a metallic material and studio lighting.',
            uses: ['Create a decorative gift or award graphic', 'Show material settings on a complex mesh'],
            data: 'The mesh is the same kind of parametric rose, and gold comes from the material. The table lists the settings that make it look golden.',
            columns: ['Setting', 'Value'],
            rows: [['Base color', '#d4a437'], ['Metalness', 1], ['Roughness', 0.3], ['Main light intensity', 2], ['Petal waves', 8]],
        },
        'surface-leather': {
            about: 'A folded shape is covered with leather images for color, bumps and roughness.',
            uses: ['Preview a material on a shape', 'Learn how detail images combine'],
            data: 'Give one image per material channel, all with the same size and tiling, plus a separate parametric mesh. A mismatch in tiling makes the grain slide across the surface.',
            columns: ['Material channel', 'Image', 'Tiles across', 'Tiles down'],
            rows: [['Color', 'Leather color', 10, 10], ['Bumps', 'Leather normals', 10, 10], ['Roughness', 'Leather roughness', 10, 10]],
        },
        'surface-mollusc-shell': {
            about: 'A shell winds up along a growing spiral, produced by a formula with a few growth settings.',
            uses: ['Explain spiral growth in nature', 'Change parameters to compare shells'],
            data: 'Give u around the tube, v along the spiral and the resulting x, y and z. These rows use a tube whose size and distance from the axis grow evenly with v.',
            columns: parametricColumns,
            rows: parametricSurface(
                2 * Math.PI,
                0,
                4 * Math.PI,
                (u, v) => {
                    const growth = v / (4 * Math.PI)
                    const radius = growth * (1.5 + Math.cos(u))

                    return [radius * Math.cos(v), radius * Math.sin(v), growth * (Math.sin(u) - 3)]
                },
            ),
        },
        'surface-theme-roses': {
            about: 'A set of generated roses appears in several color themes next to each other.',
            uses: ['Compare color themes on one shape', 'Create a decorative series'],
            data: 'All roses share one mesh formula, and each has its own color range and position. The table lists those differences.',
            columns: ['Rose', 'Dark color', 'Light color', 'Column', 'Row'],
            rows: [['Crimson', '#6b0f1a', '#e8596b', 0, 0], ['Amber', '#8a4b08', '#f2b84b', 1, 0], ['Violet', '#3f1d6b', '#a77be0', 0, 1], ['Teal', '#0b4f4a', '#5cc7bb', 1, 1]],
        },
    },
)

export const routeGlExampleDetails = describeExamples(
    {
        uses: ['Show long-distance connections', 'Reveal hubs in a route network'],
        adapt: 'Routes in 3D are not available. Use "graph" with origin, destination and weight, or rank the hubs with "bar".',
    },
    {
        'line3d-orthographic': {
            about: 'A path winds through space in a view without perspective, so equal lengths look equal at any depth.',
            uses: ['Trace a trajectory with three coordinates', 'Compare lengths without perspective'],
            data: 'Give x, y and z in path order. These rows sample a coil that gets wider in the middle: x = r cos t, y = r sin t, z = t with r = sin(t / 4) + 1.',
            columns: surfaceColumns,
            rows: range(13, index => [round((1 + Math.sin(index / 4)) * Math.cos(index)), round((1 + Math.sin(index / 4)) * Math.sin(index)), index]),
            adapt: 'Drop one coordinate and use "scatter" to view the path from one side.',
        },
        'lines3d-airline-on-globe': {
            about: 'Tens of thousands of flight routes are bent around a globe as thin glowing lines.',
            uses: ['Show worldwide connections', 'Create a striking view of an air network'],
            data: 'Give both ends of each route with coordinates. Routes on the far side are hidden, so use a flat view for a complete comparison.',
            columns: ['From', 'From longitude', 'From latitude', 'To', 'To longitude', 'To latitude'],
            rows: [['LHR', -0.45, 51.47, 'DXB', 55.36, 25.25], ['DXB', 55.36, 25.25, 'SYD', 151.18, -33.95], ['LAX', -118.41, 33.94, 'NRT', 140.39, 35.76], ['CPT', 18.6, -33.96, 'LHR', -0.45, 51.47]],
        },
        'lines3d-flights': {
            about: 'Flight arcs rise above a dark flat map, and the reader picks an airline to see its routes.',
            uses: ['Compare the networks of airlines', 'Filter a large route list'],
            data: 'Give airline, origin and destination with coordinates. The arc height shows nothing about altitude. Filter by airline before drawing, because all routes at once cover the map.',
            columns: ['Airline', 'From', 'From longitude', 'From latitude', 'To', 'To longitude', 'To latitude'],
            rows: [['Airline A', 'FRA', 8.57, 50.03, 'IST', 28.75, 41.26], ['Airline A', 'FRA', 8.57, 50.03, 'JFK', -73.78, 40.64], ['Airline B', 'DOH', 51.61, 25.27, 'BKK', 100.75, 13.69], ['Airline B', 'DOH', 51.61, 25.27, 'CDG', 2.55, 49.01]],
        },
        'lines3d-flights-gl': {
            about: 'The full route list is drawn by the graphics card in one pass, with blending that brightens busy corridors.',
            uses: ['Draw a complete route network at once', 'See traffic density from overlap'],
            data: 'Give coordinate pairs without per-route styling to stay fast. Brightness grows with overlap, which reflects the number of routes and not the number of flights.',
            columns: ['From longitude', 'From latitude', 'To longitude', 'To latitude'],
            rows: [[-84.43, 33.64, -87.9, 41.98], [-84.43, 33.64, -97.04, 32.9], [-87.9, 41.98, -104.67, 39.86], [2.55, 49.01, 4.76, 52.31], [116.58, 40.08, 121.81, 31.14]],
            adapt: 'Name the airports, count the routes for each and use "bar". Large route sets cannot be drawn.',
        },
        'lines3d-flights-on-geo3d': {
            about: 'Routes arch over a raised 3D world map with lit country blocks.',
            uses: ['Present routes on a sculpted map', 'Combine countries and connections'],
            data: 'Give the two ends of each route and keep country boundaries in a separate map. Raised countries can cover low arcs, so keep the relief flat.',
            columns: ['From', 'From longitude', 'From latitude', 'To', 'To longitude', 'To latitude', 'Flights per week'],
            rows: [['MAD', -3.57, 40.47, 'BOG', -74.15, 4.7, 21], ['MAD', -3.57, 40.47, 'MEX', -99.07, 19.44, 28], ['ADD', 38.8, 8.98, 'JNB', 28.24, -26.14, 14], ['DEL', 77.1, 28.57, 'SIN', 103.99, 1.36, 35]],
            adapt: 'Keep both airport codes and flights per week and use "graph" or "sankey".',
        },
        'linesGL-ny': {
            about: 'A million street segments of New York are drawn by the graphics card, so the city plan stays smooth to zoom.',
            uses: ['Explore a huge street or river network', 'Show line density at city scale'],
            data: 'The Apache version loads binary coordinates in chunks. Every street has an identifier and ordered positions, and segments of different streets must stay separate.',
            columns: ['Street', 'Point order', 'Longitude', 'Latitude'],
            rows: [['A-101', 1, -73.9712, 40.7831], ['A-101', 2, -73.9698, 40.7825], ['A-101', 3, -73.9683, 40.7818], ['B-207', 1, -73.9442, 40.6782], ['B-207', 2, -73.9428, 40.6779]],
            adapt: 'Add up the street length per district and use "bar". Street maps are not available.',
        },
    },
)

export const flowGlExampleDetails = describeExamples(
    {
        uses: ['Show direction and speed across an area', 'Find eddies and calm zones', 'Inspect a simulated field'],
        adapt: 'Moving particles are not available. Calculate the speed per cell, label the columns and rows with text and use "heatmap".',
    },
    {
        'flowGL-noise': {
            about: 'Particles drift across a flat plot and follow a vector field generated from noise.',
            data: 'Give x, y and the velocity components vx and vy on an even grid. Particle count and trail length are display settings. The sample field turns around the center of the grid.',
            columns: ['x', 'y', 'vx', 'vy'],
            rows: range(9, index => [index % 3, Math.floor(index / 3), 1 - Math.floor(index / 3), index % 3 - 1]),
        },
        'global-wind-visualization': {
            about: 'Wind streams move over a flat world map, with color showing the speed.',
            uses: ['Show wind patterns at one moment', 'Explain trade winds and jet streams'],
            data: 'Give longitude, latitude, eastward wind u and northward wind v in meters per second for one time and one height. The particles move much faster than real wind.',
            columns: ['Longitude', 'Latitude', 'u (m/s)', 'v (m/s)'],
            rows: [[-30, 15, -7.2, -2.1], [-30, 45, 9.4, 1.8], [0, 15, -5.1, -1.6], [0, 45, 6.3, -0.7], [30, 15, -3.8, -2.9], [30, 45, 4.1, 0.6]],
        },
        'global-wind-visualization-2': {
            about: 'A second wind view uses finer particles and a different color scale over a dark map.',
            uses: ['Compare particle settings for a flow', 'Present wind on a dark display'],
            data: 'Give the same four columns for a denser grid. This sample covers a southern region where strong westerly wind appears as large positive u values. Regular spacing is required.',
            columns: ['Longitude', 'Latitude', 'u (m/s)', 'v (m/s)'],
            rows: [[60, -50, 14.2, 1.1], [60, -40, 9.8, -0.9], [60, -30, 2.4, 2.2], [80, -50, 15.6, -1.7], [80, -40, 10.7, 0.4], [80, -30, 1.3, 3]],
        },
    },
)

export const graphGlExampleDetails = describeExamples(
    {
        uses: ['Explore a network with thousands of nodes', 'Find communities and hubs'],
        kind: 'graph',
    },
    {
        'graphgl-gpu-layout': {
            about: 'A large network arranges itself on the graphics card while the reader watches clusters form.',
            data: 'Give links with source, target and weight. The layout is random at the start, so clusters matter and exact positions do not. The sample has two clusters joined by one link.',
            columns: ['From', 'To', 'Weight'],
            rows: [['a1', 'a2', 1], ['a1', 'a3', 1], ['a2', 'a3', 1], ['a3', 'b1', 1], ['b1', 'b2', 1], ['b1', 'b3', 1], ['b2', 'b3', 1]],
            omits: 'the graphics card layout and only suits a small network on a circle',
        },
        'graphgl-large-internet': {
            about: 'Tens of thousands of internet nodes and links use prepared positions and are colored by community.',
            uses: ['Present the structure of a very large network', 'Show communities as color'],
            data: 'Give links between network identifiers. Compute positions and communities in advance, because laying out this many nodes takes long. The sample uses numbers reserved for documentation.',
            columns: ['Network', 'Connected network', 'Links'],
            rows: [['AS64496', 'AS64497', 3], ['AS64496', 'AS64498', 2], ['AS64497', 'AS64499', 1], ['AS64498', 'AS64499', 4], ['AS64499', 'AS64500', 2]],
            omits: 'large networks, prepared positions or community colors',
        },
        'graphgl-npm-dep': {
            about: 'The npm dependency network is drawn on the graphics card, with size growing with the number of dependents.',
            uses: ['Explore a package ecosystem at full size', 'Find packages that many others need'],
            data: 'Give one row per dependency, from the package to the one it requires. Count the incoming links of a package to size its node. For a supported chart, keep one package and its neighbors.',
            columns: ['Package', 'Requires', 'Weight'],
            rows: [['chart-kit', 'color-tools', 1], ['chart-kit', 'scale-math', 1], ['map-kit', 'scale-math', 1], ['map-kit', 'geo-shapes', 1], ['dash-app', 'chart-kit', 1], ['dash-app', 'map-kit', 1]],
            omits: 'large networks or node sizes',
        },
    },
)

export const geographyGlExampleDetails = describeExamples(
    {
        uses: ['Compare regions by height', 'Present regional data as a relief'],
        kind: 'bar',
    },
    {
        'geo3d': {
            about: 'Regions become raised blocks with realistic light and shadow, used as a stage for other layers.',
            data: 'Give one value per region if the blocks should carry data. Boundaries come from a map file whose region names must match. The plain example gives all blocks the same height.',
            columns: ['Region', 'Block height'],
            rows: [['North', 3], ['East', 3], ['South', 3], ['West', 3]],
            omits: '3D regions',
        },
        'geo3d-with-different-height': {
            about: 'Each region rises to its own height, so a measure can be read as relief.',
            uses: ['Compare a regional measure as height', 'Make one region stand out'],
            data: 'Give region and height. Near blocks hide those behind them and perspective changes apparent height, so add the numbers.',
            columns: ['Region', 'Height'],
            rows: [['Highlands', 14], ['Lakes', 5], ['Coast', 8], ['Plains', 3], ['Capital', 21]],
            omits: '3D regions of different height',
        },
        'map3d-alcohol-consumption': {
            about: 'Countries rise and change color with yearly alcohol consumption per person.',
            uses: ['Compare consumption between countries', 'Show a health measure on a world map'],
            data: 'Give country and liters of pure alcohol per adult and year, all from one year and source. The sample values are illustrative and rounded. Height and color repeat the same number.',
            columns: ['Country', 'Liters per adult'],
            rows: [['Country A', 12.4], ['Country B', 10.9], ['Country C', 8.2], ['Country D', 5.6], ['Country E', 1.3]],
            omits: 'the 3D map',
        },
        'map3d-buildings': {
            about: 'Building outlines of a city quarter are raised to their real height with light and shadow.',
            uses: ['Preview a district', 'Compare building heights in place'],
            data: 'Give each building an identifier and a height in meters. Its outline is a separate polygon. This table compares height only.',
            columns: ['Building', 'Height (m)'],
            rows: [['B-01', 42], ['B-02', 18], ['B-03', 67], ['B-04', 23], ['B-05', 95], ['B-06', 31]],
            omits: 'building shapes or shadows',
        },
        'map3d-wood-city': {
            about: 'A city model looks like carved wood, with wood images on its blocks and warm light.',
            uses: ['Create a model-style city picture', 'Present a development plan'],
            data: 'Give building heights and outlines as for any 3D city. The wood images are decoration and need their own files.',
            columns: ['Block', 'Height (m)'],
            rows: [['Market hall', 16], ['Tower', 88], ['Library', 24], ['Housing row', 19], ['Station', 28]],
            omits: 'wood materials or 3D blocks',
        },
        'map3d-wood-map': {
            about: 'A world map is rendered as wooden pieces, one per country, on a wooden table.',
            uses: ['Decorate a world map', 'Show visited countries as raised pieces'],
            data: 'Give each country a height, for example 2 for highlighted and 1 for the others. Heights that small are a flag and not a measurement, so explain them.',
            columns: ['Country', 'Piece height'],
            rows: [['Portugal', 2], ['Morocco', 1], ['Greece', 2], ['Mongolia', 1], ['Uruguay', 2]],
            omits: 'the wooden map',
        },
    },
)

export const scatterGlExampleDetails = describeExamples(
    {
        uses: ['Inspect the relationship of three measures', 'Find clusters and outliers', 'Rotate a point cloud to find structure'],
        adapt: 'Drop the third measure and use "scatter", or keep the names and all measures and use "parallel".',
    },
    {
        'scatter3d': {
            about: 'Foods are placed by three nutrients, with color and size for two more, and the axes can be reassigned.',
            data: 'Give one row per food with numeric nutrients per 100 grams. Depth is hard to judge in a still picture, so rotation or a second view is needed.',
            columns: ['Food', 'Protein (g)', 'Fat (g)', 'Carbohydrate (g)', 'Energy (kcal)'],
            rows: [['Peanuts', 25.8, 49.2, 16.1, 567], ['Rice', 2.7, 0.3, 28.2, 130], ['Egg', 12.6, 9.5, 0.7, 143], ['Dark chocolate', 7.8, 42.6, 45.9, 598], ['Apple', 0.3, 0.2, 13.8, 52]],
            kind: 'parallel',
            omits: 'a 3D plot and draws each food as a line across the measures',
        },
        'scatter3D-dataset': {
            about: 'Income, population and life expectancy come from a named table and place each country record in space.',
            uses: ['Explore three country measures', 'Map table columns to three axes'],
            data: 'Give named columns for income, population, life expectancy, country and year. Population spans several magnitudes, so use a logarithmic axis or its logarithm.',
            columns: ['Income', 'Life expectancy', 'Population', 'Country', 'Year'],
            rows: [[14300, 75.1, 145500000, 'Brazil', 2010], [35011, 83.1, 127300000, 'Japan', 2010], [21328, 76.4, 38300000, 'Poland', 2010], [2900, 60.1, 159400000, 'Nigeria', 2010]],
            adapt: 'Use "scatter" with income and life expectancy, and mention population in the text.',
        },
        'scatter3d-globe-population': {
            about: 'Population points lie on a globe, with color and size showing the number of people.',
            uses: ['Show settlement on a globe', 'Compare the density of continents'],
            data: 'Give longitude, latitude and population per point. The far side is hidden, so a flat view is better for comparison.',
            columns: ['Longitude', 'Latitude', 'Population (k)'],
            rows: [[90.4, 23.8, 9100], [-58.4, -34.6, 3100], [18.1, 59.3, 980], [174.8, -36.8, 1600], [126.9, 37.6, 9700]],
            adapt: 'Name the places and rank them with "bar". A globe is not available.',
        },
        'scatter3d-orthographic': {
            about: 'A 3D point cloud is shown without perspective, so equal distances look equal at every depth.',
            uses: ['Compare positions without perspective', 'Line up points with the axes'],
            data: 'Give x, y and z on comparable scales. Without perspective, near and far points have the same size, so rotate the view to judge depth. These points sit on the corners of a cube with one in the middle.',
            columns: surfaceColumns,
            rows: [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0], [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1], [0.5, 0.5, 0.5]],
            adapt: 'Drop one coordinate and use "scatter" for a view from one side.',
        },
        'scatter3d-scatter': {
            about: 'A 3D cloud stands next to flat scatter plots of its pairs, so each side view can be checked.',
            uses: ['Check a 3D impression against flat views', 'Explore three measures as pairs'],
            data: 'Give one complete row per observation with three numbers. The flat panels are the same points with one measure removed.',
            columns: ['Observation', 'Length (mm)', 'Width (mm)', 'Mass (g)'],
            rows: [['P1', 51, 35, 14], ['P2', 49, 30, 13], ['P3', 70, 32, 47], ['P4', 64, 31, 45], ['P5', 63, 33, 60], ['P6', 58, 27, 51]],
            kind: 'parallel',
            omits: 'the 3D cloud or linked panels. For one flat panel, keep two measures and use "scatter"',
        },
        'scatter3d-simplex-noise': {
            about: 'A block of points is colored and sized by a noise value at each position in space.',
            uses: ['Look inside a 3D field', 'Preview generated clouds or materials'],
            data: 'Give x, y, z and the value on an even grid. Points in front hide the inside, so filter by value to look through the block. The sample is a smooth wave on a 3 by 3 by 2 grid.',
            columns: ['x', 'y', 'z', 'Value'],
            rows: range(18, index => {
                const x = index % 3
                const y = Math.floor(index / 3) % 3
                const z = Math.floor(index / 9)

                return [x, y, z, round(Math.sin(x + z) * Math.cos(y))]
            }),
            adapt: 'Choose one z layer, label x and y with text and use "heatmap" with the value.',
        },
        'scatterGL-gps': {
            about: 'Ten million GPS positions are drawn as faint points, and streets appear from the overlap alone.',
            uses: ['Show travel density from raw positions', 'Render very large point sets'],
            data: 'The Apache version loads binary coordinates in chunks. Remove identities and trim the start and end of trips, because raw traces can reveal homes and habits.',
            columns: ['Longitude', 'Latitude'],
            rows: [[8.5402, 47.3782], [8.5405, 47.3779], [8.5409, 47.3775], [8.5414, 47.377], [8.5391, 47.3788], [8.5386, 47.3793], [8.5421, 47.3766]],
            kind: 'scatter',
            omits: 'millions of points or a basemap, so use a random sample of at most 5,000 rows',
        },
        'scattergl-weibo': {
            about: 'Check-ins from Weibo light up a country as glowing points in three intensity groups.',
            uses: ['Show activity centers across a country', 'Create a night-lights style map'],
            data: 'Give longitude, latitude and an intensity group. Dark areas can mean few users of the service and not few people. Aggregate positions before sharing them.',
            columns: ['Longitude', 'Latitude', 'Intensity group'],
            rows: [[114.1, 22.5, 'Strong'], [120.2, 30.3, 'Strong'], [118.8, 32.1, 'Medium'], [112.9, 28.2, 'Medium'], [126.6, 45.8, 'Weak'], [102.7, 25, 'Weak']],
            adapt: 'Use "scatter" with longitude and latitude, one chart per intensity group. A basemap is not available.',
        },
    },
)
