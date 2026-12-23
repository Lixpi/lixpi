import {
    describeExamples,
    range,
    round,
} from './detail.ts'

const cityColumns = ['City', 'Longitude', 'Latitude', 'PM2.5 (µg/m³)']
const locationAdaptation = 'Maps are not available as a chart kind, so rank the places with "bar" using the place name and its value.'

export const scatterExampleDetails = describeExamples(
    {
        uses: ['Check whether two measures are related', 'Find outliers and clusters', 'Compare individual observations'],
        kind: 'scatter',
    },
    {
        'scatter-simple': {
            about: 'Each dot is one observation placed by two numbers, showing the overall shape of their relationship.',
            data: 'Give two numeric columns, with the likely cause or input as x. Keep one row per observation and do not average them first, because averages hide spread.',
            columns: ['x', 'y'],
            rows: [[10, 8.04], [8.07, 6.95], [13, 7.58], [9.05, 8.81], [11, 8.33], [14, 7.66], [13.4, 6.81], [10, 6.33], [14, 8.96], [12.5, 6.82]],
        },
        'scatter-anscombe-quartet': {
            about: 'Four small datasets share nearly the same average, variance and fitted line but look completely different when plotted.',
            uses: ['Teach why data should be plotted before it is summarized', 'Show how one outlier shapes a fitted line'],
            data: 'Name the dataset on every row and keep all four at eleven points. The rows here are the full first dataset and the fourth, where a single point creates the slope.',
            columns: ['Dataset', 'x', 'y'],
            rows: [['I', 10, 8.04], ['I', 8, 6.95], ['I', 13, 7.58], ['I', 9, 8.81], ['I', 11, 8.33], ['I', 14, 9.96], ['I', 6, 7.24], ['I', 4, 4.26], ['I', 12, 10.84], ['I', 7, 4.82], ['I', 5, 5.68], ['IV', 8, 6.58], ['IV', 8, 5.76], ['IV', 8, 7.71], ['IV', 8, 8.84], ['IV', 8, 8.47], ['IV', 8, 7.04], ['IV', 8, 5.25], ['IV', 19, 12.5], ['IV', 8, 5.56], ['IV', 8, 7.91], ['IV', 8, 6.89]],
            adapt: 'Make one "scatter" chart per dataset with the x and y columns, and keep the axis ranges in mind when comparing them.',
        },
        'scatter-clustering': {
            about: 'Points are grouped by a k-means transform and colored by the cluster they were assigned to.',
            uses: ['Segment observations with two measures', 'Show the result of a clustering run'],
            data: 'Supply raw x and y, then the assigned cluster. Put both measures on comparable scales before clustering, because the larger range dominates distance. The number of clusters is a choice, so state it.',
            columns: ['x', 'y', 'Cluster'],
            rows: [[3.28, 1.97], [3.19, 2.41], [2.94, 1.62], [0.35, 4.12], [0.61, 3.78], [0.12, 4.44], [-2.52, 2.91], [-2.88, 3.26], [-2.31, 2.54]]
                .map(([x, y], index) => [x!, y!, `Cluster ${Math.floor(index / 3) + 1}`]),
            adapt: 'Use "scatter" with only x and y, or make one "scatter" chart per cluster.',
        },
        'scatter-clustering-process': {
            about: 'The k-means algorithm is replayed step by step: centers move and points change membership until nothing shifts.',
            uses: ['Teach how k-means converges', 'Inspect how assignments change between steps'],
            data: 'Record the step, each point and its cluster at that step. A point keeps its coordinates and only the assignment changes. Here point P3 moves to the second cluster in step 2.',
            columns: ['Step', 'Point', 'x', 'y', 'Cluster'],
            rows: [[1, 'P1', 1.1, 2, 'A'], [1, 'P2', 1.4, 2.3, 'A'], [1, 'P3', 3.2, 3.6, 'A'], [1, 'P4', 4.4, 4.1, 'B'], [2, 'P1', 1.1, 2, 'A'], [2, 'P2', 1.4, 2.3, 'A'], [2, 'P3', 3.2, 3.6, 'B'], [2, 'P4', 4.4, 4.1, 'B']],
            adapt: 'Filter to the final step and use "scatter" with x and y.',
        },
        'scatter-exponential-regression': {
            about: 'Observations and a fitted exponential curve show growth that speeds up over time.',
            uses: ['Check whether growth is exponential', 'Describe compounding with a fitted curve'],
            data: 'Give the measured x and y pairs. A fit of the form y = a·e^(bx) needs y values above zero. Do not extend the curve far beyond the last observation.',
            columns: ['Year index', 'Output'],
            rows: [[1, 4862.4], [2, 5294.7], [3, 5934.5], [4, 7171], [5, 8964.4], [6, 10202.2], [7, 11962.5], [8, 14928.3], [9, 16909.2], [10, 18547.9], [11, 21617.8], [12, 26638.1]],
            omits: 'the fitted curve, so compute it separately and quote the equation',
        },
        'scatter-effect': {
            about: 'Two standout observations pulse with a ripple while the remaining dots stay still.',
            uses: ['Draw attention to an outlier', 'Mark the observation being discussed'],
            data: 'Give the numeric pairs and record which rows to emphasize. Reserve the effect for one or two points, because many moving points compete for attention.',
            columns: ['Height (cm)', 'Weight (kg)'],
            rows: [[161.2, 51.6], [167.5, 59], [159.5, 49.2], [157, 63], [155.8, 53.6], [170, 59], [172.7, 105.2], [153.4, 42], [166, 69.8], [176.2, 66.8]],
            omits: 'the ripple effect',
        },
        'scatter-linear-regression': {
            about: 'A straight line fitted by least squares runs through the points, with its equation printed at the end.',
            uses: ['Estimate how much y changes per unit of x', 'Summarize a roughly linear relationship'],
            data: 'Supply raw pairs with at least a few distinct x values. The line describes association and not cause, and a single extreme x can tilt it, so inspect the points first.',
            columns: ['x', 'y'],
            rows: [[0.067732, 3.176513], [0.42781, 3.816464], [0.995731, 4.550095], [0.738336, 4.256571], [0.981083, 4.560815], [0.526171, 3.929515], [0.378887, 3.52617], [0.033859, 3.156393], [0.132791, 3.110301], [0.247809, 3.476346]],
            omits: 'the fitted line or its equation',
        },
        'scatter-polynomial-regression': {
            about: 'A curved fit follows data that bends, using a polynomial of a chosen degree.',
            uses: ['Describe a relationship with a turning point', 'Compare a curved fit with a straight one'],
            data: 'Give raw pairs and choose the lowest degree that captures the bend. High degrees follow the noise and swing wildly at the edges of the data.',
            columns: ['Year', 'Rate'],
            rows: [[1986, 21.3], [1989, 19.1], [1992, 17.4], [1995, 16.2], [1998, 15.6], [2001, 15.5], [2004, 16.1], [2007, 17.2], [2010, 18.8]],
            omits: 'the fitted curve',
        },
        'scatter-jitter': {
            about: 'Points in each category are nudged sideways so overlapping observations become visible.',
            uses: ['Compare raw observations across groups', 'Reveal repeated values hidden under one dot'],
            data: 'Give the category and the measured value per observation. The sideways offset is random and carries no meaning, so never store it as data.',
            columns: ['Day', 'Response (ms)'],
            rows: [['Mon', 120], ['Mon', 122], ['Mon', 122], ['Mon', 131], ['Tue', 98], ['Tue', 98], ['Tue', 104], ['Tue', 111], ['Wed', 140], ['Wed', 143], ['Wed', 143], ['Wed', 156]],
            adapt: 'Summarize each day with its five quartile values and use "boxplot", or replace the day with a number and use "scatter".',
        },
        'scatter-punchCard': {
            about: 'Bubble size shows how busy each hour of each weekday is, on a grid of hours by days.',
            uses: ['Find busy hours in a week', 'Show commit, visit or ticket rhythms'],
            data: 'Count events per hour and weekday, and include empty cells as zero. Use one time zone for all events. Scale bubble area to the count, because scaling the radius exaggerates busy hours.',
            columns: ['Hour', 'Weekday', 'Commits'],
            rows: ['Mon', 'Wed', 'Fri'].flatMap(
                (day, dayIndex) => ['9:00', '12:00', '15:00', '18:00'].map(
                    (hour, hourIndex) => [hour, day, [[6, 3, 11, 5], [9, 4, 14, 7], [8, 2, 6, 1]][dayIndex]![hourIndex]!],
                ),
            ),
            kind: 'heatmap',
            omits: 'bubbles and colors each cell by its count instead',
        },
        'scatter-single-axis': {
            about: 'Each weekday gets its own horizontal hour axis, with bubble size showing activity along it.',
            uses: ['Compare daily rhythms in stacked strips', 'Show events along several parallel timelines'],
            data: 'Give weekday, hour and count for each event slot. Use the same hour range on every strip, or the rows cannot be compared vertically.',
            columns: ['Hour', 'Weekday', 'Events'],
            rows: [['8a', 'Saturday', 1], ['12p', 'Saturday', 4], ['8p', 'Saturday', 9], ['8a', 'Sunday', 0], ['12p', 'Sunday', 6], ['8p', 'Sunday', 5], ['8a', 'Monday', 8], ['12p', 'Monday', 5], ['8p', 'Monday', 3]],
            kind: 'heatmap',
            omits: 'one axis per weekday or bubble size',
        },
        'scatter-weight': {
            about: 'Height and weight are plotted for two groups, with the range, peaks and averages of each group marked.',
            uses: ['Compare two populations on two measures', 'Judge how much two groups overlap'],
            data: 'Record group, height and weight per person, and remove anything that identifies the person. Report the group sizes, because averages of small groups move a lot.',
            columns: ['Group', 'Height (cm)', 'Weight (kg)'],
            rows: [['Group 1', 161.2, 51.6], ['Group 1', 167.5, 59], ['Group 1', 159.5, 49.2], ['Group 1', 157, 63], ['Group 1', 170, 59], ['Group 2', 174, 65.6], ['Group 2', 175.3, 71.8], ['Group 2', 193.5, 80.7], ['Group 2', 186.5, 72.6], ['Group 2', 181.5, 74.8]],
            adapt: 'Use one "scatter" chart per group with height and weight, since a supported scatter has a single series.',
        },
        'scatter-aggregate-bar': {
            about: 'Individual dots for two groups merge into two bars that show each group average, then split up again.',
            uses: ['Connect raw observations with a summary', 'Explain what an average leaves out'],
            data: 'Keep the group with each observation, because the bar is computed from the same rows. The averages here are 55.2 for the first group and 72.7 for the second.',
            columns: ['Group', 'Height (cm)', 'Weight (kg)'],
            rows: [['Group 1', 161.2, 51.6], ['Group 1', 167.5, 59], ['Group 1', 159.5, 49.2], ['Group 1', 164, 61], ['Group 2', 174, 65.6], ['Group 2', 175.3, 71.8], ['Group 2', 193.5, 80.7], ['Group 2', 186.5, 72.7]],
            adapt: 'Chart the raw pairs with "scatter" and the two averages with "bar" as separate charts.',
        },
        'scatter-label-align-right': {
            about: 'Labels for all points line up in a column at the right edge, linked to their dots by thin lines.',
            uses: ['Name every point without overlap', 'Read labels as a list beside the plot'],
            data: 'Give each point a short unique name with its x and y. A right-hand column works best when points are spread vertically.',
            columns: ['Name', 'x', 'y'],
            rows: [['Atlas', 12, 88], ['Beacon', 34, 71], ['Cedar', 27, 54], ['Drift', 58, 39], ['Echo', 46, 22], ['Fjord', 71, 9]],
            adapt: 'Drop the names and use "scatter", then refer to the notable points in the text.',
        },
        'scatter-label-align-top': {
            about: 'Point labels are lifted into one row along the top edge, with lines leading down to the dots.',
            uses: ['Name points spread from left to right', 'Annotate a sequence of measurements'],
            data: 'Use short names, because they share one row, and points that are well spaced along x. Overlapping names are shifted sideways.',
            columns: ['Name', 'x', 'y'],
            rows: [['Kiln', 8, 31], ['Loom', 22, 47], ['Mill', 39, 18], ['Nail', 55, 62], ['Oven', 73, 40], ['Pump', 91, 26]],
            adapt: 'Drop the names and use "scatter", then name the points in the text.',
        },
        'scatter-symbol-morph': {
            about: 'A field of points changes shape on a timer, moving through circles, rectangles, triangles and other symbols.',
            uses: ['Demonstrate symbol transitions', 'Preview the available point shapes'],
            data: 'Any numeric pairs will do, because the positions stay fixed while the shape changes. Use shape for a category only when it stays constant.',
            columns: ['x', 'y'],
            rows: [[0.1, 0.72], [0.18, 0.35], [0.31, 0.58], [0.44, 0.14], [0.52, 0.81], [0.67, 0.4], [0.79, 0.66], [0.93, 0.27]],
            omits: 'changing symbols',
        },
        'scatter-large': {
            about: 'About a million points are drawn in a fast mode, which turns individual dots into visible density.',
            uses: ['Explore a very large numeric sample', 'See density where single points no longer matter'],
            data: 'Supply plain numeric pairs without per-point styling. The Apache version generates its points. These rows are a small excerpt of a comparable cloud.',
            columns: ['x', 'y'],
            rows: range(16, index => [round(index / 4, 2), round(Math.sin(index / 4) + (index * 7 % 5) / 10, 2)]),
            omits: 'very large samples, so draw a random sample of at most 5,000 rows or bin the data into a "heatmap"',
        },
        'scatter-nebula': {
            about: 'Hundreds of thousands of tiny translucent points build up a glowing cloud that can be zoomed.',
            uses: ['Show the shape of a huge point cloud', 'Explore dense regions by zooming in'],
            data: 'The Apache version loads binary coordinate files, since text would be too slow. Provide numeric x and y pairs, and thin them at random so dense and sparse regions keep their relation.',
            columns: ['x', 'y'],
            rows: [[-3.1, 2.4], [-2.8, 2.6], [-2.7, 2.1], [-0.4, 0.2], [-0.2, 0.1], [0, -0.3], [0.1, 0.2], [0.3, -0.1], [1.9, -1.6], [2.2, -1.9], [2.6, -1.4]],
            omits: 'translucent density or zoom',
        },
        'scatter-stream-visual': {
            about: 'A point cloud loads in chunks while a visual range filter already highlights the points received so far.',
            uses: ['Load a large sample without blocking the page', 'Filter by intensity while data arrives'],
            data: 'Give x, y and an intensity value per point. Send points in random order, because sorted chunks make early views misleading.',
            columns: ['x', 'y', 'Intensity'],
            rows: [[0.12, 0.44, 0.9], [0.28, 0.61, 0.4], [0.35, 0.52, 0.7], [0.51, 0.3, 0.2], [0.63, 0.74, 0.8], [0.88, 0.18, 0.1]],
            adapt: 'Drop the intensity and use "scatter" with a finished sample of at most 5,000 rows.',
        },
        'bubble-gradient': {
            about: 'Income is plotted against life expectancy, bubble area shows population and color separates two years.',
            uses: ['Compare three measures per country', 'Show how a population moved between two dates'],
            data: 'Give x, y, size, name and year. Scale bubble area and not radius to the population. Income spreads over a wide range, so consider a logarithmic axis.',
            columns: ['Income', 'Life expectancy', 'Population', 'Country', 'Year'],
            rows: [[28604, 77, 17096869, 'Australia', 1990], [31163, 77.4, 27662440, 'Canada', 1990], [1516, 68, 1154605773, 'China', 1990], [44056, 81.8, 23968973, 'Australia', 2015], [43294, 81.7, 35939927, 'Canada', 2015], [13334, 76.9, 1376048943, 'China', 2015]],
            adapt: 'Keep income and life expectancy for one year and use "scatter". Bubble size and color are not available.',
        },
        'scatter-aqi-color': {
            about: 'Day of month and air quality set the position for three cities, while size and color add two more pollutants.',
            uses: ['Inspect several pollutants together', 'Compare cities across one month'],
            data: 'Give the city, the day and one column per pollutant with its unit. Limit the visual channels to four or so, because readers lose track beyond that.',
            columns: ['City', 'Day', 'AQI', 'PM2.5', 'SO2'],
            rows: [['Beijing', 1, 55, 9, 6], ['Beijing', 2, 25, 11, 9], ['Beijing', 3, 56, 7, 6], ['Guangzhou', 1, 26, 37, 13], ['Guangzhou', 2, 85, 62, 8], ['Guangzhou', 3, 78, 38, 7], ['Shanghai', 1, 91, 45, 5], ['Shanghai', 2, 65, 27, 9], ['Shanghai', 3, 83, 60, 13]],
            adapt: 'Use "scatter" for two pollutants at a time, or pivot the AQI by day and city for "line".',
        },
        'scatter-nutrients': {
            about: 'Thousands of foods are plotted by two nutrients, and menus let the reader choose which nutrient goes on each axis.',
            uses: ['Explore a wide table two columns at a time', 'Look for foods with an unusual balance'],
            data: 'Give one row per food with its group and nutrients per 100 grams. Keep missing nutrients null, since a missing value is not the same as zero.',
            columns: ['Food', 'Group', 'Protein (g)', 'Calcium (g)', 'Fiber (g)'],
            rows: [['Lentils, cooked', 'Legumes', 9, 0.019, 7.9], ['Almonds', 'Nuts', 21.2, 0.269, 12.5], ['Cheddar', 'Dairy', 24.9, 0.721, 0], ['Broccoli', 'Vegetables', 2.8, 0.047, 2.6], ['Oats', 'Cereals', 16.9, 0.054, 10.6]],
            adapt: 'Choose two nutrient columns and use "scatter" with only those numbers.',
        },
        'scatter-nutrients-matrix': {
            about: 'A grid of small scatter plots sets each nutrient against the others, with linked selection across the grid.',
            uses: ['Scan many pairs of measures for relationships', 'See one selection in every pair'],
            data: 'Give one row per food and three to six numeric columns in fixed units. Every pair of columns becomes a panel, so the number of panels grows with the square of the columns.',
            columns: ['Food', 'Protein (g)', 'Fat (g)', 'Carbohydrate (g)', 'Fiber (g)'],
            rows: [['Chickpeas', 8.9, 2.6, 27.4, 7.6], ['Walnuts', 15.2, 65.2, 13.7, 6.7], ['Banana', 1.1, 0.3, 22.8, 2.6], ['Salmon', 20.4, 13.4, 0, 0], ['Rye bread', 8.5, 3.3, 48.3, 5.8]],
            kind: 'parallel',
            omits: 'the grid of scatter panels and shows each food as a line across the measures',
        },
        'scatter-polar-punchCard': {
            about: 'Hours run around a circle and weekdays form rings, with bubble size showing activity in each slot.',
            uses: ['Show a daily cycle as a clock', 'Present weekly activity as a poster graphic'],
            data: 'Count events per weekday and hour and keep quiet slots as zero. The circle shows midnight continuity well, but comparing two distant hours is harder than on a grid.',
            columns: ['Hour', 'Weekday', 'Commits'],
            rows: [['12a', 'Saturday', 5], ['6a', 'Saturday', 0], ['12p', 'Saturday', 4], ['6p', 'Saturday', 6], ['12a', 'Sunday', 7], ['6a', 'Sunday', 0], ['12p', 'Sunday', 6], ['6p', 'Sunday', 2]],
            kind: 'heatmap',
            omits: 'the circular layout or bubble size',
        },
        'scatter-life-expectancy-timeline': {
            about: 'Bubbles for countries drift as a timeline runs from 1800 onward, tracing income, health and population.',
            uses: ['Tell a long development story', 'Compare the paths of countries'],
            data: 'Give one row per country and year with income, life expectancy and population. Use the same countries in every frame so bubbles move and do not blink in and out.',
            columns: ['Year', 'Country', 'Income', 'Life expectancy', 'Population'],
            rows: [[1800, 'Australia', 815, 34.05, 351014], [1800, 'Canada', 1314, 39, 645526], [1900, 'Australia', 4500, 54, 3764000], [1900, 'Canada', 4300, 50, 5500000], [2000, 'Australia', 35200, 79.5, 19164000], [2000, 'Canada', 36900, 79.3, 30736000]],
            adapt: 'Filter to one year and use "scatter" with income and life expectancy.',
        },
        'scatter-painter-choice': {
            about: 'Colors used in paintings are placed by year and hue, with bubble size showing how much of the canvas each color covers.',
            uses: ['Study palettes over a career', 'Relate a category with its own color to time'],
            data: 'Extract the main colors of each work and record year, hue in degrees, coverage and the color itself. Hue is circular, so 359 and 1 are neighbors even though the axis puts them far apart.',
            columns: ['Painter', 'Year', 'Hue (°)', 'Coverage (%)', 'Color'],
            rows: [['Painter A', 1881, 38, 24, '#c9a25a'], ['Painter A', 1884, 205, 17, '#5b86a3'], ['Painter A', 1889, 221, 31, '#33528f'], ['Painter B', 1902, 12, 28, '#b5533c'], ['Painter B', 1907, 96, 14, '#7d9a4f']],
            adapt: 'Use "scatter" with year and hue only. The dots cannot take the painted color.',
        },
        'effectScatter-bmap': {
            about: 'City air quality is shown as bubbles on a Baidu street map, with ripples on the most polluted cities.',
            uses: ['Locate the worst readings on a street map', 'Highlight a top five by place'],
            data: 'Give city, longitude, latitude and reading. Baidu uses its own BD-09 coordinates, so GPS positions must be converted first. The basemap also needs a Baidu key.',
            columns: cityColumns,
            rows: [['Harbin', 126.63, 45.75, 114], ['Beijing', 116.46, 39.92, 79], ['Shanghai', 121.48, 31.22, 25], ['Guangzhou', 113.23, 23.16, 38], ['Lanzhou', 103.73, 36.03, 99]],
            adapt: locationAdaptation,
        },
        'scatter-world-population': {
            about: 'Country populations appear as bubbles on a world map, placed at a representative point in each country.',
            uses: ['Compare absolute population by place', 'Avoid the area bias of a shaded map'],
            data: 'Give country, coordinates and population for one year. Scale bubble area to population. A single center point is a simplification, so do not read it as where people live.',
            columns: ['Country', 'Longitude', 'Latitude', 'Population (thousands)'],
            rows: [['Brazil', -55, -10, 196935], ['Nigeria', 8, 10, 164193], ['Germany', 9, 51, 82163], ['Indonesia', 120, -5, 243802], ['Canada', -100, 54, 34350]],
            adapt: locationAdaptation,
        },
        'scatter-logarithmic-regression': {
            about: 'A fitted logarithmic curve rises quickly and then flattens as x grows.',
            uses: ['Describe diminishing returns', 'Model learning or saturation effects'],
            data: 'Give raw pairs with x above zero, because the logarithm is undefined at zero. A logarithmic curve keeps rising slowly and never reaches a ceiling, so it does not model a hard limit.',
            columns: ['Practice hours', 'Score'],
            rows: [[1, 34], [2, 45], [4, 57], [6, 62], [9, 71], [13, 76], [18, 82], [25, 88], [34, 93]],
            omits: 'the fitted curve',
        },
        'effectScatter-map': {
            about: 'City readings sit on a drawn country map and the five highest pulse with ripples.',
            uses: ['Call out the top places in a ranking', 'Present a geographic alert board'],
            data: 'Give city, coordinates and reading, then sort by reading to pick the highlighted few. Coordinates have to match the map projection and boundary data in use.',
            columns: cityColumns,
            rows: [['Daqing', 125.03, 46.58, 279], ['Wuhan', 114.31, 30.52, 273], ['Hefei', 117.27, 31.86, 229], ['Langfang', 116.7, 39.53, 193], ['Zhuji', 120.23, 29.71, 186], ['Sanya', 109.51, 18.25, 54]],
            adapt: locationAdaptation,
        },
        'scatter-map': {
            about: 'Hundreds of city air quality readings appear as small dots on a country map, colored by value.',
            uses: ['Show regional patterns in station readings', 'Find areas with missing stations'],
            data: 'Give one row per city with coordinates and one reading from the same day. Dots mark measured places only, so empty areas mean no station and not clean air.',
            columns: cityColumns,
            rows: [['Haikou', 110.35, 20.02, 44], ['Lhasa', 91.11, 29.97, 24], ['Xining', 101.74, 36.56, 57], ['Kunming', 102.73, 25.04, 39], ['Tianjin', 117.2, 39.13, 105]],
            adapt: locationAdaptation,
        },
        'scatter-map-brush': {
            about: 'Drawing a rectangle or polygon over a city map selects stations, and a bar list beside it shows their readings.',
            uses: ['Compare the places inside a chosen area', 'Link a map with a ranked list'],
            data: 'Give each place a unique name with coordinates and a reading. The linked list uses the same rows, so there is no second table to maintain.',
            columns: cityColumns,
            rows: [['Nanjing', 118.78, 32.04, 67], ['Suzhou', 120.62, 31.32, 50], ['Hangzhou', 120.19, 30.26, 84], ['Ningbo', 121.56, 29.86, 57], ['Wuxi', 120.29, 31.59, 52]],
            adapt: 'Select the places by coordinates yourself and rank them with "bar", because maps and brushing are not available.',
        },
        'scatter-weibo': {
            about: 'Check-ins from a social network are layered as three point clouds of rising intensity that outline a country.',
            uses: ['Reveal activity centers from check-ins', 'Show dense location data as points of light'],
            data: 'Give longitude, latitude and an intensity class. Round or aggregate positions before sharing, since single check-ins can expose where a person was.',
            columns: ['Longitude', 'Latitude', 'Intensity class'],
            rows: [[116.4, 39.9, 'High'], [121.5, 31.2, 'High'], [113.3, 23.1, 'High'], [104.1, 30.7, 'Medium'], [108.9, 34.3, 'Medium'], [87.6, 43.8, 'Low'], [91.1, 29.7, 'Low']],
            adapt: 'Use "scatter" with longitude and latitude for a rough outline without a basemap, or count check-ins per region for "bar".',
        },
    },
)

const waveCells = (
    width: number,
    height: number,
): number[][] =>
    range(width * height, index => {
        const x = index % width
        const y = Math.floor(index / width)

        return [x, y, round(0.5 + Math.sin(x / 2) * Math.cos(y / 2) / 2)]
    })

export const heatmapExampleDetails = describeExamples(
    {
        uses: ['Find concentrations across two dimensions', 'Compare many cells at once', 'Spot rows or columns that behave differently'],
        kind: 'heatmap',
    },
    {
        'heatmap-cartesian': {
            about: 'A grid of weekdays by hours uses color to show how many events fall in each slot.',
            data: 'Give one row per hour and weekday with its count. Include zeros for quiet slots, because a missing cell means unknown. List rows in the order the hours and days should appear.',
            columns: ['Hour', 'Weekday', 'Events'],
            rows: ['Sat', 'Fri', 'Thu'].flatMap(
                (day, dayIndex) => ['9a', '10a', '11a', '12p', '1p'].map(
                    (hour, hourIndex) => [hour, day, [[0, 2, 4, 1, 1], [1, 3, 6, 5, 7], [2, 4, 4, 14, 12]][dayIndex]![hourIndex]!],
                ),
            ),
        },
        'heatmap-large': {
            about: 'Twenty thousand generated cells form a smooth noise field with a continuous color scale.',
            uses: ['Render a dense grid such as an image or raster', 'Inspect gradients in simulated data'],
            data: 'Give integer grid positions and one number per cell. The Apache grid measures 200 by 100. The sample is a small wave field computed on an 8 by 5 grid.',
            columns: ['Column', 'Row', 'Value'],
            rows: waveCells(8, 5),
            adapt: 'Turn the column and row positions into text labels such as "c0" and "r0" and use "heatmap", keeping the grid within 5,000 cells.',
        },
        'heatmap-large-piecewise': {
            about: 'The same kind of dense grid is colored in a few fixed steps, which produces clear bands like a contour map.',
            uses: ['Classify a raster into levels', 'Print a grid with few colors'],
            data: 'Give grid positions and values, then choose the class limits before looking at the picture. Equal steps are easy to explain, while uneven steps need a stated reason. The Class column shows quarters of the 0 to 1 range.',
            columns: ['Column', 'Row', 'Value', 'Class'],
            rows: waveCells(6, 4).map(
                ([x, y, value]) => [x!, y!, value!, `Level ${Math.min(
                    Math.floor(value! * 4),
                    3,
                ) + 1}`],
            ),
            adapt: 'Use text labels for the positions, keep either the value or the class number as the third column and use "heatmap". Its color scale is continuous.',
        },
        'heatmap-bmap': {
            about: 'Points along hiking routes glow on a Baidu street map where many tracks overlap.',
            uses: ['Show popular paths on a street map', 'Reveal overlap between recorded routes'],
            data: 'Give longitude, latitude and a weight per recorded position. Convert GPS positions to the BD-09 system first. The glow radius is in pixels, so density appears to change with zoom.',
            columns: ['Longitude', 'Latitude', 'Weight'],
            rows: [[120.143, 30.236, 1], [120.142, 30.238, 1], [120.141, 30.239, 2], [120.139, 30.241, 3], [120.138, 30.243, 3], [120.136, 30.244, 1]],
            adapt: 'Count positions per labeled grid square and use "heatmap" with square column, square row and count. It has no basemap.',
        },
        'heatmap-map': {
            about: 'City readings are blurred into glowing patches on a country map instead of separate dots.',
            uses: ['Give a quick picture of hot spots', 'Summarize many nearby stations'],
            data: 'Give coordinates and a reading per place. The glow adds nearby points together, so a cluster of clean stations can look worse than one polluted station. Do not read it as interpolation.',
            columns: ['City', 'Longitude', 'Latitude', 'Reading'],
            rows: [['Jinan', 117, 36.65, 92], ['Taiyuan', 112.53, 37.87, 39], ['Zhengzhou', 113.65, 34.76, 113], ['Shijiazhuang', 114.48, 38.03, 147], ['Luoyang', 112.44, 34.7, 61]],
            adapt: locationAdaptation,
        },
    },
)

export const boxplotExampleDetails = describeExamples(
    {
        uses: ['Compare spread across groups', 'Check a distribution for skew', 'Summarize many measurements per group'],
        kind: 'boxplot',
    },
    {
        'data-transform-aggregate': {
            about: 'Raw yearly incomes per country are reduced to five summary values by a dataset transform and drawn as sideways boxes.',
            uses: ['Summarize long tables by group', 'Compare income spread between countries'],
            data: 'Start from one row per country and year and group by country. Compute the minimum, lower quartile, median, upper quartile and maximum with one quartile method. This table holds the finished summary, sorted by median.',
            columns: ['Country', 'Min', 'Q1', 'Median', 'Q3', 'Max'],
            rows: [['China', 530, 610, 990, 1780, 13334], ['Poland', 3670, 5400, 9800, 11700, 24787], ['France', 5180, 9600, 18100, 30600, 37599], ['Germany', 3770, 9100, 19700, 31500, 44053], ['Norway', 4180, 9200, 26400, 48900, 64304]],
            omits: 'horizontal boxes or the transform, so calculate the summary first',
        },
        'boxplot-light-velocity': {
            about: 'Five runs of the Michelson light speed experiment are compared as boxes, with outliers drawn as separate dots.',
            uses: ['Compare repeated experiment runs', 'Separate outliers from typical spread'],
            data: 'Give raw measurements per run or their five-number summary. Tukey whiskers end at the most extreme value within 1.5 times the box height, and points outside are listed as outliers. The first run here has an outlier at 650, so its lower whisker stops at 740.',
            columns: ['Run', 'Lower whisker', 'Q1', 'Median', 'Q3', 'Upper whisker'],
            rows: [['Run 1', 740, 850, 940, 980, 1070], ['Run 2', 760, 800, 845, 885, 960], ['Run 3', 840, 840, 855, 880, 910], ['Run 4', 720, 767.5, 815, 865, 920], ['Run 5', 740, 807.5, 810, 870, 950]],
            omits: 'outlier dots, so list them in a note',
        },
        'boxplot-light-velocity2': {
            about: 'The same experiment is drawn with horizontal boxes, which leaves room for longer run names.',
            uses: ['Compare distributions with long group names', 'Read spreads along a horizontal scale'],
            data: 'Use the same five ordered values per run as for vertical boxes. State the whisker rule, because whiskers at the extremes and whiskers at 1.5 box heights look alike. Speeds are in km/s above 299,000.',
            columns: ['Experiment run', 'Lower whisker', 'Q1', 'Median', 'Q3', 'Upper whisker'],
            rows: [['First morning run', 740, 850, 940, 980, 1070], ['Second morning run', 760, 800, 845, 885, 960], ['Afternoon run', 840, 840, 855, 880, 910], ['Evening run', 720, 767.5, 815, 865, 920]],
            omits: 'horizontal boxes or outlier dots',
        },
        'boxplot-multi': {
            about: 'Three experiments place their boxes side by side in every category, with a zoom slider for long lists.',
            uses: ['Compare distributions across two groupings', 'Check whether a method behaves alike in every group'],
            data: 'Name both the category and the experiment for each box and order the five values from minimum to maximum. Each box should rest on enough samples to make quartiles meaningful, so record the sample size.',
            columns: ['Category', 'Experiment', 'Min', 'Q1', 'Median', 'Q3', 'Max'],
            rows: [['Site 0', 'A', 12, 31, 48, 66, 91], ['Site 0', 'B', 8, 25, 41, 59, 83], ['Site 0', 'C', 20, 38, 55, 71, 96], ['Site 1', 'A', 15, 29, 44, 63, 88], ['Site 1', 'B', 10, 27, 39, 54, 79], ['Site 1', 'C', 18, 41, 57, 74, 98]],
            adapt: 'Join category and experiment into one label such as "Site 0 A" and use "boxplot".',
        },
    },
)

export const radarExampleDetails = describeExamples(
    {
        uses: ['Compare profiles across several qualities', 'Show strengths and gaps', 'Compare a plan with a result'],
        kind: 'radar',
    },
    {
        'radar': {
            about: 'A planned budget and actual spending form two polygons over six departments.',
            data: 'Give one row per profile and one column per axis. Each axis can have its own maximum, so state it. The enclosed area depends on the order of the axes and should not be compared as a number.',
            columns: ['Profile', 'Sales', 'Administration', 'IT', 'Support', 'Development', 'Marketing'],
            rows: [['Allocated budget', 4200, 3000, 20000, 35000, 50000, 18000], ['Actual spending', 5000, 14000, 28000, 26000, 42000, 21000]],
            omits: 'a fixed maximum per axis and scales each axis to the data',
        },
        'radar-aqi': {
            about: 'Every day in three cities is a thin translucent polygon over six pollutants, so typical shapes build up.',
            uses: ['Compare typical pollution profiles', 'See variation across many days'],
            data: 'Give one row per city and day with every pollutant. Many translucent polygons show a pattern while hiding single days, so use another chart to look one up.',
            columns: ['City and day', 'AQI', 'PM2.5', 'PM10', 'CO', 'NO2', 'SO2'],
            rows: [['Beijing 1', 55, 9, 56, 0.46, 18, 6], ['Beijing 2', 25, 11, 21, 0.65, 34, 9], ['Guangzhou 1', 26, 37, 27, 1.163, 27, 13], ['Guangzhou 2', 85, 62, 71, 1.195, 60, 8], ['Shanghai 1', 91, 45, 125, 0.82, 34, 23], ['Shanghai 2', 65, 27, 78, 0.86, 45, 29]],
            omits: 'color by city or translucent layering',
        },
        'radar-custom': {
            about: 'Two restyled radars appear side by side, one circular with split rings and one with labeled corner points.',
            uses: ['Adapt a radar to a brand style', 'Compare grid shapes and label styles'],
            data: 'Both radars take the usual profile rows. The first has five unlabeled dimensions and the second has named school subjects, all with one shared maximum per radar.',
            columns: ['Profile', 'Language', 'Math', 'Science', 'History', 'Arts', 'Sports'],
            rows: [['Student A', 120, 118, 130, 100, 99, 70], ['Student B', 100, 93, 50, 90, 70, 60]],
            omits: 'circular grids, custom colors or point labels',
        },
        'radar2': {
            about: 'Browser shares for a run of years overlap as polygons, with color running from the oldest year to the newest.',
            uses: ['Show a gradual shift in a profile', 'Compare the first and last year of a mix'],
            data: 'Give one row per year and one share column per browser, each row adding up to 100. For exact trends over many years, a line per browser is easier to read.',
            columns: ['Year', 'Browser A (%)', 'Browser B (%)', 'Browser C (%)', 'Browser D (%)', 'Browser E (%)'],
            rows: [['2021', 46, 24, 16, 9, 5], ['2022', 49, 21, 15, 10, 5], ['2023', 53, 17, 14, 11, 5], ['2024', 58, 13, 12, 12, 5]],
            omits: 'the color scale by year',
        },
        'radar-multiple': {
            about: 'Several radars with different axes share one canvas: a software score, a phone comparison and monthly rainfall.',
            uses: ['Show different profiles that need different axes', 'Compare two phones beside other profiles'],
            data: 'Keep one table per radar, because the axes differ. This sample is the phone comparison, scored from 0 to 100 on every axis.',
            columns: ['Phone', 'Appearance', 'Camera', 'System', 'Performance', 'Screen'],
            rows: [['Phone A', 85, 90, 90, 95, 95], ['Phone B', 95, 80, 95, 90, 93]],
            omits: 'several radars in one chart, so make one chart per table',
        },
    },
)

export const parallelExampleDetails = describeExamples(
    {
        uses: ['Compare records across several measures', 'Find trade-offs between neighboring axes', 'Spot records that follow an unusual path'],
        kind: 'parallel',
    },
    {
        'parallel-simple': {
            about: 'Three products cross four vertical axes, with the last axis holding text grades instead of numbers.',
            data: 'Give one row per record and one column per axis. This table replaces the text grade with a number from 1 (poor) to 5 (excellent) so that every axis is numeric. A low price is good while a low score is bad, so say which direction is better on each axis.',
            columns: ['Product', 'Price', 'Net weight', 'Amount', 'Score (1 to 5)'],
            rows: [['Product 1', 12.99, 100, 82, 4], ['Product 2', 9.99, 80, 77, 3], ['Product 3', 20, 120, 60, 5]],
            omits: 'text categories on an axis',
        },
        'parallel-aqi': {
            about: 'Daily readings for three cities run across eight pollution axes, colored by city.',
            uses: ['Compare multivariate daily records', 'Find pollutants that rise together'],
            data: 'Give one row per city and day with all pollutants. Put related pollutants next to each other, because only relationships between neighboring axes are visible.',
            columns: ['City and day', 'AQI', 'PM2.5', 'PM10', 'CO', 'NO2', 'SO2'],
            rows: [['Beijing 1', 55, 9, 56, 0.46, 18, 6], ['Beijing 2', 82, 58, 90, 1.77, 68, 33], ['Guangzhou 1', 26, 37, 27, 1.163, 27, 13], ['Guangzhou 2', 78, 38, 74, 1.363, 37, 7], ['Shanghai 1', 91, 45, 125, 0.82, 34, 23], ['Shanghai 2', 109, 81, 121, 1.22, 68, 51]],
            omits: 'color by city',
        },
        'parallel-nutrients': {
            about: 'Thousands of foods become thin lines across many nutrient axes, with brushing to isolate a range.',
            uses: ['Filter a wide table by several measures', 'Find foods that meet several limits together'],
            data: 'Give one row per food with nutrients per 100 grams in fixed units. Standardize only if you say so, and drop foods with missing nutrients because a line cannot skip an axis.',
            columns: ['Food', 'Protein (g)', 'Fiber (g)', 'Sodium (g)', 'Vitamin C (mg)'],
            rows: [['Red pepper', 1, 2.1, 0.004, 127.7], ['Kidney beans', 8.7, 6.4, 0.001, 1.2], ['Orange', 0.9, 2.4, 0, 53.2], ['Feta', 14.2, 0, 0.917, 0], ['Spinach', 2.9, 2.2, 0.079, 28.1]],
            omits: 'brushing on the axes',
        },
        'scatter-matrix': {
            about: 'A grid of scatter plots for air measures is linked with parallel axes, so a selection in one shows in the other.',
            uses: ['Explore pairs and full records together', 'Trace a cluster across every measure'],
            data: 'Give one complete row per observation. Both views draw from the same rows. Four to six measures keep the panel grid readable.',
            columns: ['Observation', 'AQI', 'PM2.5', 'PM10', 'NO2'],
            rows: [['Day 1', 55, 9, 56, 18], ['Day 2', 25, 11, 21, 34], ['Day 3', 56, 7, 63, 14], ['Day 4', 33, 7, 29, 16], ['Day 5', 42, 24, 44, 40], ['Day 6', 82, 58, 90, 68]],
            omits: 'the scatter panels or linked selection',
        },
    },
)
