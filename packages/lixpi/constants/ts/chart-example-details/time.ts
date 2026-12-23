import {
    describeExamples,
    range,
    round,
} from './detail.ts'

const priceColumns = ['Date', 'Open', 'Close', 'Low', 'High']

export const candlestickExampleDetails = describeExamples(
    {
        uses: ['Read opening, closing and extreme prices per period', 'Spot reversals and wide trading ranges', 'Compare buying and selling pressure'],
        kind: 'candlestick',
    },
    {
        'candlestick-simple': {
            about: 'Four trading days show their open and close as a body and their low and high as thin wicks.',
            data: 'Give the date, then open, close, low and high in that order. Low must not exceed the open or close, and high must not fall below them. Many exports use open, high, low, close, so reorder the columns first.',
            columns: priceColumns,
            rows: [['2025-10-24', 20, 34, 10, 38], ['2025-10-25', 40, 35, 30, 50], ['2025-10-26', 31, 38, 28, 44], ['2025-10-27', 38, 15, 5, 42]],
        },
        'custom-ohlc': {
            about: 'Each day is a vertical range line with a left tick at the open and a right tick at the close, instead of a filled body.',
            uses: ['Show many days in little width', 'Follow the Western bar chart convention'],
            data: 'Use the same four prices per day as a candlestick. The Apache version draws the ticks with a custom series, and the direction shows only by which tick is higher.',
            columns: priceColumns,
            rows: [['2025-01-06', 10452, 10583, 10432, 10592], ['2025-01-07', 10584, 10572, 10511, 10584], ['2025-01-08', 10564, 10573, 10499, 10573], ['2025-01-09', 10571, 10606, 10559, 10611], ['2025-01-10', 10606, 10618, 10578, 10624]],
            omits: 'open and close ticks and uses filled bodies',
        },
        'candlestick-sh': {
            about: 'A stock index is drawn as candles with moving averages over 5, 10, 20 and 30 days, plus marks for highs and lows.',
            uses: ['Read price action against its trend', 'Review several months of an index'],
            data: 'Give the four prices per trading day in date order. A moving average is the mean of the last n closes, so the first n - 1 days have none. Closed days are simply absent.',
            columns: priceColumns,
            rows: [['2025-01-24', 2320.26, 2320.26, 2287.3, 2362.94], ['2025-01-27', 2300, 2291.3, 2288.26, 2308.38], ['2025-01-28', 2295.35, 2346.5, 2295.35, 2346.92], ['2025-01-29', 2347.22, 2358.98, 2337.35, 2363.8], ['2025-01-30', 2360.75, 2382.48, 2347.89, 2383.76], ['2025-01-31', 2383.43, 2385.42, 2371.23, 2391.82]],
            omits: 'moving averages, markers or a zoom slider',
        },
        'candlestick-large': {
            about: 'Hundreds of thousands of generated candles are drawn in a fast mode with volume columns underneath.',
            uses: ['Scan a very long price history', 'Zoom from years to minutes'],
            data: 'Give timestamp, open, close, low, high and volume in ascending order. The Apache version creates random data. Aggregate minutes to days by taking the first open, last close, lowest low, highest high and the sum of volume.',
            columns: ['Time', 'Open', 'Close', 'Low', 'High', 'Volume'],
            rows: [['2025-01-01 09:30', 12000, 12014, 11992, 12019, 340], ['2025-01-01 09:31', 12014, 12008, 12001, 12021, 285], ['2025-01-01 09:32', 12008, 12031, 12006, 12034, 512], ['2025-01-01 09:33', 12031, 12027, 12018, 12040, 398]],
            adapt: 'Drop the volume column and use "candlestick", then show volume as a second chart with "bar". Stay within 5,000 rows.',
        },
        'candlestick-touch': {
            about: 'Price and volume panels share one pointer, and a drag handle at the bottom works on touch screens.',
            uses: ['Inspect a day on a phone', 'Read price and volume for the same date together'],
            data: 'Give prices and volume in one row per day, so the linked pointer reads both from the same date.',
            columns: ['Date', 'Open', 'Close', 'Low', 'High', 'Volume'],
            rows: [['2025-03-28', 17512.58, 17633.11, 17434.27, 17642.81, 86160000], ['2025-03-29', 17652.36, 17716.66, 17652.36, 17790.11, 79330000], ['2025-03-30', 17716.05, 17685.09, 17669.72, 17755.7, 102600000], ['2025-03-31', 17661.74, 17792.75, 17568.02, 17811.48, 104890000]],
            adapt: 'Drop the volume column and use "candlestick", then chart volume with "bar" using the same dates.',
        },
        'intraday-breaks-1': {
            about: 'A price line for one trading session skips the lunch closure with a break in the time axis.',
            uses: ['Plot a session with a pause', 'Remove dead time from a schedule or shift'],
            data: 'Give one timestamped price per interval and list each closed period with its start and end. The line joins 11:30 to 13:00 directly, so mark the break where trading stopped.',
            columns: ['Time', 'Price'],
            rows: [['09:30', 98.2], ['10:00', 99.1], ['10:30', 98.7], ['11:00', 99.6], ['11:30', 100.3], ['13:00', 100.1], ['13:30', 101.2], ['14:00', 100.8], ['14:30', 101.9], ['15:00', 102.4]],
            kind: 'line',
            omits: 'a marked break, although its evenly spaced labels already leave out the closed period',
        },
        'intraday-breaks-2': {
            about: 'Several trading days run together, with breaks for each lunch closure and each night between sessions.',
            uses: ['Plot several sessions without overnight gaps', 'Show weekday activity without weekends'],
            data: 'Give full timestamps with date and time, then list every closed period. Overnight breaks can hide a price jump, so keep the last and first reading around each one.',
            columns: ['Time', 'Price'],
            rows: [['04-09 09:30', 102.4], ['04-09 11:30', 103.1], ['04-09 13:00', 102.9], ['04-09 15:00', 104], ['04-10 09:30', 106.2], ['04-10 11:30', 105.5], ['04-10 13:00', 105.7], ['04-10 15:00', 104.8]],
            kind: 'line',
            omits: 'marked breaks between sessions',
        },
        'candlestick-brush': {
            about: 'Brushing a stretch of candles selects the same days in the volume panel below and highlights both.',
            uses: ['Study one stretch of a price history', 'Compare volume inside and outside a period'],
            data: 'Give prices, volume and the direction of each day, with 1 for a day that closed higher and -1 for one that closed lower. Direction sets the color of the volume column.',
            columns: ['Date', 'Open', 'Close', 'Low', 'High', 'Volume', 'Direction'],
            rows: [['2025-01-02', 10452.74, 10409.85, 10367.41, 10554.96, 168890000, -1], ['2025-01-05', 10411.85, 10544.07, 10411.85, 10575.92, 221290000, 1], ['2025-01-06', 10543.85, 10538.66, 10454.37, 10584.07, 191460000, -1], ['2025-01-07', 10535.46, 10529.03, 10432, 10587.55, 225490000, -1], ['2025-01-08', 10530.07, 10592.44, 10480.86, 10651.99, 237770000, 1]],
            adapt: 'Keep the date and four prices and use "candlestick", then chart volume with "bar" for the same dates.',
        },
        'candlestick-sh-2015': {
            about: 'A volatile year of an index is shown as candles with moving average lines and a zoom slider.',
            uses: ['Explain a rally and the drop after it', 'Compare calm and volatile months'],
            data: 'Give daily prices for the full period in date order. Label the event windows in text, since the candles show what happened and not why. The sample covers a few days around a peak.',
            columns: priceColumns,
            rows: [['06-10', 5049.2, 5106.04, 5001.49, 5164.16], ['06-11', 5101.44, 5121.59, 5050.77, 5122.46], ['06-12', 5143.34, 5166.35, 5103.4, 5178.19], ['06-15', 5174.42, 5062.99, 5048.74, 5176.79], ['06-16', 5004.41, 4887.43, 4842.1, 5029.68], ['06-17', 4890.55, 4967.9, 4767.22, 4983.66]],
            omits: 'moving average lines or a zoom slider',
        },
    },
)

const calendarColumns = ['Date', 'Steps']
const days = (
    month: string,
    count: number,
    read: (index: number) => number,
): (string | number)[][] => range(count, index => [`${month}-${String(index + 1).padStart(2, '0')}`, read(index)])

export const calendarExampleDetails = describeExamples(
    {
        uses: ['Find daily and weekly patterns', 'Spot missing or unusual days', 'Review a month or year at a glance'],
        kind: 'bar',
    },
    {
        'calendar-simple': {
            about: 'A full year appears as a grid of small squares, one per day, with darker squares for higher values.',
            data: 'Give an ISO date and one number per day. Leave out days without a measurement, because a zero would be colored as a real low.',
            columns: ['Date', 'Contributions'],
            rows: days(
                '2025-01',
                14,
                index => index % 7 > 4 ? 1 : 4 + (index * 5) % 9,
            ),
            omits: 'the calendar grid. For a grid, label each day by week and weekday and use "heatmap"',
        },
        'calendar-heatmap': {
            about: 'Daily step counts fill a year grid with five color classes, a title and month separators.',
            uses: ['Review a year of habits', 'Classify days into activity levels'],
            data: 'Give one total per date and choose class limits that mean something, such as a goal of 10,000 steps. A day must be cut at local midnight for the whole series.',
            columns: calendarColumns,
            rows: [['2025-03-01', 8420], ['2025-03-02', 12110], ['2025-03-03', 5630], ['2025-03-04', 9790], ['2025-03-05', 10440], ['2025-03-06', 3020], ['2025-03-07', 7980], ['2025-03-08', 14350]],
            omits: 'the calendar grid or color classes',
        },
        'calendar-vertical': {
            about: 'Several years stand next to each other as tall calendars, with weeks running downward.',
            uses: ['Compare the same season across years', 'Fit calendars into a tall page'],
            data: 'Use full dates that include the year, since every calendar selects its rows by year. Apply one color scale to all years so shades stay comparable.',
            columns: ['Date', 'Visitors'],
            rows: [['2023-07-01', 410], ['2023-07-02', 455], ['2023-07-03', 290], ['2024-07-01', 372], ['2024-07-02', 340], ['2024-07-03', 361], ['2025-07-01', 515], ['2025-07-02', 548], ['2025-07-03', 497]],
            omits: 'one calendar per year or the vertical layout',
        },
        'calendar-horizontal': {
            about: 'Three years are stacked as wide calendar strips that share a single color scale.',
            uses: ['Scan several years for recurring peaks', 'See when an activity started or stopped'],
            data: 'Use one row per date across all years and keep the year in the date. Strips have equal length, so a partial year leaves an empty part that needs a note.',
            columns: ['Date', 'Commits'],
            rows: [['2023-11-20', 6], ['2023-11-21', 9], ['2023-11-22', 2], ['2024-11-20', 11], ['2024-11-21', 14], ['2024-11-22', 8], ['2025-11-20', 4], ['2025-11-21', 7], ['2025-11-22', 13]],
            omits: 'the calendar strips or a shared color scale',
        },
        'calendar-graph': {
            about: 'Arrows connect selected dates on a calendar grid to show the order of milestones.',
            uses: ['Trace a release or approval path through a month', 'Show dependencies between dated events'],
            data: 'Give the date each step starts from, the date it leads to and the days between them. Dates act as node names, so write them identically wherever they appear.',
            columns: ['From', 'To', 'Days between'],
            rows: [['2025-02-04', '2025-02-10', 6], ['2025-02-10', '2025-02-13', 3], ['2025-02-13', '2025-02-20', 7], ['2025-02-20', '2025-02-26', 6]],
            kind: 'sankey',
            omits: 'the calendar grid, so the dates become linked blocks in sequence',
        },
        'calendar-lunar': {
            about: 'A month grid shows each date with its lunar calendar day and marks the solar terms.',
            uses: ['Publish a calendar with two date systems', 'Plan events by lunar date'],
            data: 'Give the Gregorian date, the lunar day name and the solar term when there is one. Take lunar dates from a published calendar, because no simple formula produces them.',
            columns: ['Date', 'Lunar day', 'Solar term'],
            rows: [['2017-03-01', 'Second month, day 4', null], ['2017-03-02', 'Second month, day 5', null], ['2017-03-03', 'Second month, day 6', null], ['2017-03-04', 'Second month, day 7', null], ['2017-03-05', 'Second month, day 8', 'Waking of Insects']],
            adapt: 'This is a text calendar without a measure, so use a document table.',
        },
        'calendar-pie': {
            about: 'Every day cell of a month holds a small pie that splits the day into activities.',
            uses: ['Compare how days are divided', 'Review a month of time tracking'],
            data: 'Give one row per date with a column per activity in hours. Each row should add up to the same total, 24 here, so the pies can be compared.',
            columns: ['Date', 'Work (h)', 'Play (h)', 'Sleep (h)'],
            rows: [['2025-02-03', 9, 7, 8], ['2025-02-04', 10, 6, 8], ['2025-02-05', 8, 9, 7], ['2025-02-06', 11, 5, 8], ['2025-02-07', 7, 8, 9], ['2025-02-08', 2, 13, 9]],
            kind: 'stackedBar',
            omits: 'the calendar cells or pies and stacks the hours for each date',
        },
        'calendar-charts': {
            about: 'Several calendars on one page combine a heatmap, scatter dots, highlighted days and linked dates.',
            uses: ['Combine daily values with marked events', 'Build an annual activity report'],
            data: 'Give the daily value and, on marked days only, the value again in the second column with null elsewhere. All layers read from the same dates.',
            columns: ['Date', 'Daily value', 'Marked day'],
            rows: [['2025-04-01', 320, null], ['2025-04-02', 410, null], ['2025-04-03', 965, 965], ['2025-04-04', 280, null], ['2025-04-05', 505, null], ['2025-04-06', 890, 890], ['2025-04-07', 340, null]],
            omits: 'calendars, dots or links between dates',
        },
    },
)

export const themeRiverExampleDetails = describeExamples(
    {
        uses: ['Show how topics grow and fade over time', 'Compare the changing mix of a total', 'Give an impression of overall volume'],
        adapt: 'Pivot it to one row per date with a column per group and use "stackedBar". The flowing shape around a center line is not available.',
    },
    {
        'themeRiver-basic': {
            about: 'Six topics flow as colored bands around a central line, and the width of a band shows its value on each date.',
            data: 'Give date, value and topic, with an entry for every topic on every date. Use 0 for a topic that is absent, because a missing entry breaks the band. The bands have no baseline, so exact values are hard to read.',
            columns: ['Date', 'Value', 'Topic'],
            rows: [['2025-11-08', 10, 'Design'], ['2025-11-09', 15, 'Design'], ['2025-11-10', 35, 'Design'], ['2025-11-08', 35, 'Research'], ['2025-11-09', 36, 'Research'], ['2025-11-10', 37, 'Research'], ['2025-11-08', 21, 'Writing'], ['2025-11-09', 25, 'Writing'], ['2025-11-10', 27, 'Writing']],
        },
        'themeRiver-lastfm': {
            about: 'Listening history for many artists runs as bands, showing when each artist came and went.',
            uses: ['Review listening or reading habits', 'Show the life span of many small topics'],
            data: 'Count plays per week and artist and fill silent weeks with 0. The time positions are week numbers here. Group rarely played artists, because very thin bands cannot be told apart.',
            columns: ['Week', 'Plays', 'Artist'],
            rows: [[1, 14, 'Artist A'], [2, 22, 'Artist A'], [3, 6, 'Artist A'], [4, 0, 'Artist A'], [1, 0, 'Artist B'], [2, 5, 'Artist B'], [3, 19, 'Artist B'], [4, 26, 'Artist B'], [1, 8, 'Artist C'], [2, 7, 'Artist C'], [3, 9, 'Artist C'], [4, 8, 'Artist C']],
        },
    },
)

export const pictorialBarExampleDetails = describeExamples(
    {
        uses: ['Compare amounts with recognizable symbols', 'Make a simple ranking easier to remember', 'Illustrate a report for a general audience'],
        kind: 'bar',
    },
    {
        'pictorialBar-bar-transition': {
            about: 'Columns made of symbols change into plain columns and back while the values stay the same.',
            data: 'Give one number per category. Both views read the same rows and share the same names, which lets each symbol column turn into its plain column.',
            columns: ['Energy source', 'Output'],
            rows: [['Solar', 220], ['Wind', 310], ['Hydro', 270], ['Biogas', 90]],
            omits: 'symbols or the transition',
        },
        'pictorialBar-body-fill': {
            about: 'Human silhouettes fill from the bottom to show the share of water in the body.',
            uses: ['Show a percentage inside a familiar shape', 'Compare a few groups against 100 percent'],
            data: 'Give one percentage per figure on a scale from 0 to 100. The silhouette is wider in some places than others, so the filled height carries the value and not the filled area.',
            columns: ['Group', 'Water (%)'],
            rows: [['Infants', 74], ['Children', 62], ['Adults', 58], ['Older adults', 52]],
            omits: 'the filled silhouettes',
        },
        'pictorialBar-dotted': {
            about: 'Dotted columns sit behind gradient columns and a line, giving a dashboard a glowing look on a dark background.',
            uses: ['Compare a value with a wider total behind it', 'Decorate a wall display'],
            data: 'Give the bar value and the line value per period. The line is always the larger number, because it stands for the total that contains the bar.',
            columns: ['Period', 'Completed', 'Total'],
            rows: [['2025-01', 82, 150], ['2025-02', 114, 175], ['2025-03', 96, 168], ['2025-04', 137, 204], ['2025-05', 121, 190]],
            omits: 'dotted columns or a line overlay and draws two plain columns per period',
        },
        'pictorialBar-forest': {
            about: 'Rows of repeated trees grow or shrink as a timeline moves through the years of a planting project.',
            uses: ['Show growth with countable pictures', 'Present an environmental measure to the public'],
            data: 'Give one row per year and state how much one tree stands for. Partial trees show the remainder, so choose a round unit.',
            columns: ['Year', 'Forest area (km²)'],
            rows: [['2018', 620], ['2019', 688], ['2020', 741], ['2021', 802], ['2022', 893], ['2023', 960]],
            omits: 'repeated trees or the timeline',
        },
        'pictorialBar-hill': {
            about: 'Curved peaks rise like mountains to show heights and survey answers, with small icons above them.',
            uses: ['Compare heights with a fitting shape', 'Give a survey result a landscape look'],
            data: 'Give one height per item in the same unit. Peaks overlap and get wider with height, which exaggerates tall items, so print the numbers.',
            columns: ['Mountain', 'Height (m)'],
            rows: [['Everest', 8849], ['Kilimanjaro', 5895], ['Mont Blanc', 4806], ['Fuji', 3776], ['Olympus', 2917]],
            omits: 'the peak shapes or icons',
        },
        'pictorialBar-spirit': {
            about: 'Rows of a repeated character are partly clipped to show each value against a fixed maximum.',
            uses: ['Show a count out of a fixed total', 'Compare scores with a mascot or icon'],
            data: 'Give a value per year with a shared maximum. A faded full row in the background shows the maximum, so all rows must use the same one.',
            columns: ['Year', 'Spirits seen', 'Maximum'],
            rows: [['2021', 891, 2000], ['2022', 1220, 2000], ['2023', 660, 2000], ['2024', 1670, 2000]],
            omits: 'repeated characters or clipping, and shows the maximum as a second column',
        },
        'pictorialBar-vehicle': {
            about: 'Repeated trains, planes, ships and other vehicles line up to show amounts for two years.',
            uses: ['Compare transport types with their own icons', 'Show two years of counts per type'],
            data: 'Give one row per vehicle and one column per year in the same unit. All icons need equal size, since a wide icon makes its row look larger.',
            columns: ['Vehicle', '2024', '2025'],
            rows: [['Train', 184, 157], ['Plane', 29, 21], ['Ship', 73, 66], ['Truck', 91, 78], ['Car', 95, 123]],
            omits: 'vehicle icons',
        },
        'pictorialBar-velocity': {
            about: 'Pointed bars with small pictures at the top compare the speed of reindeer with other movers.',
            uses: ['Compare speeds in a playful format', 'Make a very uneven ranking readable'],
            data: 'Give one speed per mover in the same unit and say whether it is a peak or an average. Extremely fast items flatten the rest, so leave them out or explain the scale.',
            columns: ['Mover', 'Top speed (km/h)'],
            rows: [['Reindeer', 80], ['Bicycle', 60], ['Horse', 70], ['Sprinter', 44], ['Scooter', 25], ['Walker', 7]],
            omits: 'pointed shapes or pictures',
        },
    },
)

const vectorRows = (
    width: number,
    height: number,
): number[][] =>
    range(width * height, index => {
        const x = index % width
        const y = Math.floor(index / width)

        return [x, y, round(
            Math.cos((x + y) / 2),
        ), round(
            Math.sin((x - y) / 2),
        )]
    })

export const customExampleDetails = describeExamples(
    {
        uses: ['Draw a shape that no standard series offers', 'Combine a range with its center or label'],
        adapt: 'Custom drawing code is not available, so reduce the table to labels and values for a supported kind.',
    },
    {
        'bar-histogram': {
            about: 'Raw measurements are counted into touching intervals, so the chart shows the shape of a distribution and not separate categories.',
            uses: ['See where measurements concentrate', 'Check a distribution for skew, gaps or two peaks', 'Choose limits for later grouping'],
            data: 'Start with raw numbers, choose equal intervals and count the values in each. Every interval includes its start and excludes its end, except the last one, which includes both. Keep empty intervals as 0 and check that the counts add up to the sample size, 40 here. If the widths differ, divide each count by its width and label the axis as density.',
            columns: ['Interval start', 'Interval end', 'Count'],
            rows: [[8, 10, 3], [10, 12, 9], [12, 14, 13], [14, 16, 7], [16, 18, 5], [18, 20, 2], [20, 22, 1]],
            adapt: 'Join each start and end into an ordered label such as "8 to 10" and use "bar" with the count. The bars will have gaps between them, so explain in the title that they are intervals.',
        },
        'custom-profit': {
            about: 'Columns of different widths show profit by height and the size of each segment by width.',
            uses: ['Show rate and volume in one shape', 'Compare markets of different size'],
            data: 'Give the start and end of each block along the x axis and its height. Blocks must touch without overlapping. The area is width times height, so say what that product means.',
            columns: ['Segment', 'Start', 'End', 'Profit per unit'],
            rows: [['A', 10, 16, 3], ['B', 16, 18, 15], ['C', 18, 26, 12], ['D', 26, 32, 22], ['E', 32, 56, 7], ['F', 56, 62, 17]],
            adapt: 'Use "bar" with the segment and its profit per unit, and mention the widths in text because supported bars have equal width.',
        },
        'custom-error-scatter': {
            about: 'Each point carries a horizontal and a vertical error bar, forming a cross that shows uncertainty in both measures.',
            uses: ['Plot measurements with error in x and y', 'Judge whether two results really differ'],
            data: 'Give the center and the lower and upper bound for both measures, with each center inside its bounds. Say whether the bounds are standard errors, standard deviations or a confidence interval.',
            columns: ['Sample', 'x', 'x low', 'x high', 'y', 'y low', 'y high'],
            rows: [['S1', 4.2, 3.9, 4.6, 11.8, 10.9, 12.6], ['S2', 5.1, 4.7, 5.4, 13.2, 12.4, 14.1], ['S3', 6.4, 6, 6.9, 12.9, 11.7, 14], ['S4', 7.3, 7.1, 7.6, 16.5, 15.8, 17.1]],
            adapt: 'Use "scatter" with the two centers and list the uncertainty in a table or note.',
        },
        'custom-bar-trend': {
            about: 'Grouped columns per category have a small trend line drawn across the years inside each group.',
            uses: ['Compare groups while showing the direction inside each one', 'Combine a grouped comparison with a trend'],
            data: 'Give one row per category and one column per year in time order. The trend line connects the tops of the columns of one category only.',
            columns: ['Category', '2022', '2023', '2024', '2025'],
            rows: [['Books', 410, 455, 520, 498], ['Games', 730, 690, 640, 615], ['Tools', 280, 310, 365, 442], ['Music', 350, 340, 360, 352]],
            kind: 'bar',
            omits: 'the trend lines inside each group',
        },
        'custom-cartesian-polygon': {
            about: 'An irregular area is drawn through a set of points on two numeric axes and clipped to the plot.',
            uses: ['Mark a target or operating zone', 'Draw a measured outline on a plot'],
            data: 'Give the corner points in drawing order around the outline. The shape closes by itself, so do not repeat the first corner. Points in the wrong order make the outline cross itself.',
            columns: ['x', 'y'],
            rows: [[12, 18], [31, 9], [54, 21], [68, 47], [49, 72], [22, 61]],
            kind: 'scatter',
            omits: 'the filled polygon and shows its corners only',
        },
        'custom-error-bar': {
            about: 'Columns show averages with thin whiskers for the lower and upper bound of each estimate.',
            uses: ['Compare averages with their uncertainty', 'Report experiment results by group'],
            data: 'Give the mean and both bounds per group, with the mean inside them. Name the interval type and the sample size. Overlapping intervals do not prove that two groups are equal.',
            columns: ['Group', 'Mean', 'Lower', 'Upper'],
            rows: [['Control', 42.1, 39.6, 44.6], ['Low dose', 47.8, 45.1, 50.5], ['Medium dose', 55.3, 51.7, 58.9], ['High dose', 53.9, 48.8, 59]],
            kind: 'bar',
            omits: 'whiskers and shows mean, lower and upper as neighboring columns',
        },
        'custom-profile': {
            about: 'A browser performance profile lays colored spans on parallel tracks, each with a start and a duration.',
            uses: ['Inspect overlapping work in a trace', 'Find gaps and long tasks'],
            data: 'Give track, activity, start and end in milliseconds from one shared zero. Spans on the same track must not overlap. Duration is end minus start.',
            columns: ['Track', 'Activity', 'Start (ms)', 'End (ms)'],
            rows: [['Main thread', 'Parse', 0, 210], ['Main thread', 'Script', 260, 940], ['Main thread', 'Layout', 980, 1120], ['Network', 'Fetch data', 90, 720], ['GPU', 'Paint', 1130, 1290]],
            adapt: 'Add up the duration per activity and use "bar". Start times and overlaps are lost.',
        },
        'cycle-plot': {
            about: 'The values of each month across several years are grouped together, with a line at the average of each month.',
            uses: ['Separate a seasonal pattern from a yearly trend', 'See whether one month is changing over the years'],
            data: 'Give one row per month with a column per year in time order and the average of those years. Within a month the values run by year, and between months the averages show the season.',
            columns: ['Month', '2022', '2023', '2024', '2025', 'Average'],
            rows: [['Jan', 20, 22, 25, 29, 24], ['Feb', 24, 25, 25, 26, 25], ['Mar', 35, 33, 31, 29, 32], ['Apr', 44, 46, 45, 49, 46]],
            kind: 'bar',
            omits: 'a line per month and shows the years and their average as grouped columns',
        },
        'custom-gantt-flight': {
            about: 'Airport gates are rows and flights are blocks from arrival to departure, which can be scrolled and dragged.',
            uses: ['Plan gate, room or machine occupancy', 'Find conflicts and free slots'],
            data: 'Give resource, booking, start and end as full timestamps in one time zone. Two bookings conflict when one starts before the other ends on the same resource.',
            columns: ['Gate', 'Flight', 'Arrival', 'Departure', 'Minutes'],
            rows: [['A1', 'LX 204', '2025-06-01 08:10', '2025-06-01 09:05', 55], ['A1', 'LX 377', '2025-06-01 09:40', '2025-06-01 10:50', 70], ['A2', 'KT 112', '2025-06-01 08:00', '2025-06-01 09:30', 90], ['B4', 'NV 880', '2025-06-01 08:45', '2025-06-01 09:25', 40]],
            adapt: 'Use "bar" with flight and minutes to compare occupancy. A schedule with real start times belongs in a document table.',
        },
        'custom-polar-heatmap': {
            about: 'Hours run around a circle and weekdays form rings, with colored cells showing how busy each slot is.',
            uses: ['Show a daily cycle without a break at midnight', 'Present weekly activity as a round graphic'],
            data: 'Give one count per weekday and hour, with zeros for quiet slots. Outer cells are larger at equal values, so judge the color and not the area.',
            columns: ['Hour', 'Weekday', 'Events'],
            rows: [['6a', 'Mon', 2], ['12p', 'Mon', 11], ['6p', 'Mon', 8], ['6a', 'Tue', 1], ['12p', 'Tue', 14], ['6p', 'Tue', 6], ['6a', 'Wed', 3], ['12p', 'Wed', 9], ['6p', 'Wed', 12]],
            kind: 'heatmap',
            omits: 'the circular layout and uses a rectangular grid',
        },
        'flame-graph': {
            about: 'Stacked call frames show where a program spends time, with callers below and the functions they call above.',
            uses: ['Find expensive code paths', 'Compare time spent inside and below a function'],
            data: 'Give the depth, start, total time and self time for each frame. A child lies inside its parent, so child totals never exceed the parent. Width is time, while left to right order is not chronological in most flame graphs.',
            columns: ['Function', 'Caller', 'Depth', 'Start (ms)', 'Total (ms)', 'Self (ms)'],
            rows: [['main', null, 0, 0, 100, 5], ['loadData', 'main', 1, 0, 60, 12], ['parseRows', 'loadData', 2, 0, 48, 48], ['render', 'main', 1, 60, 35, 10], ['layout', 'render', 2, 60, 25, 25]],
            adapt: 'Use "treemap" with the full call path and self time, or rank functions by self time with "bar". Self times add up to the total.',
        },
        'wind-barb': {
            about: 'Weather barbs show wind direction and speed over time, with waves and temperature in the same view.',
            uses: ['Read a marine or aviation forecast', 'Compare wind with wave height'],
            data: 'Give time, speed, direction and wave height. Direction is where the wind comes from, in degrees clockwise from north, so 270 is a west wind. Barb strokes follow speed classes in knots.',
            columns: ['Time', 'Wind speed (kn)', 'Direction (°)', 'Wave height (m)'],
            rows: [['06-01 00:00', 12, 250, 0.8], ['06-01 03:00', 15, 262, 1], ['06-01 06:00', 21, 270, 1.4], ['06-01 09:00', 26, 281, 1.9], ['06-01 12:00', 18, 295, 1.7]],
            adapt: 'Use "line" for speed over time and state the direction in text. Do not plot degrees on the same axis, because 359 and 1 are neighbors.',
        },
        'custom-hexbin': {
            about: 'Dense point positions are counted into hexagonal cells, with color showing how many points fall in each cell.',
            uses: ['Show density in an overplotted scatter', 'Map shots, clicks or sightings on a field'],
            data: 'Assign every raw point to the nearest hexagon center and count the points per cell. Cell size is a choice that changes the picture, so state it. These counts cover 77 points.',
            columns: ['Center x', 'Center y', 'Points'],
            rows: [[0, 0, 4], [1, 0, 9], [2, 0, 5], [0.5, 0.87, 12], [1.5, 0.87, 21], [2.5, 0.87, 8], [0, 1.73, 3], [1, 1.73, 11], [2, 1.73, 4]],
            adapt: 'Count the raw points in square cells with text labels for column and row, then use "heatmap".',
        },
        'custom-calendar-icon': {
            about: 'A month grid places several small icons in each day cell, one for every type of event on that day.',
            uses: ['Show which event types occur on each day', 'Plan content, shifts or treatments'],
            data: 'Give one row per event with date and event type, so a day can have several rows. Keep the number of types small enough for the icons to stay distinct.',
            columns: ['Date', 'Event type'],
            rows: [['2025-02-03', 'Meeting'], ['2025-02-03', 'Deadline'], ['2025-02-05', 'Travel'], ['2025-02-06', 'Meeting'], ['2025-02-11', 'Birthday'], ['2025-02-11', 'Deadline'], ['2025-02-11', 'Meeting']],
            adapt: 'Count the events per date and use "bar", or count each type per week and use "heatmap".',
        },
        'custom-wind': {
            about: 'A grid of small arrows shows wind direction by rotation and wind speed by color.',
            uses: ['Read direction and strength across an area', 'Check a simulated flow field'],
            data: 'Give the grid position with the eastward component u and the northward component v. Speed is the square root of u² + v². The components avoid the jump between 359 and 0 degrees.',
            columns: ['x', 'y', 'u', 'v'],
            rows: vectorRows(4, 3),
            adapt: 'Calculate the speed per cell, label the columns and rows with text and use "heatmap". Direction is not shown.',
        },
        'custom-gauge': {
            about: 'A gauge is drawn from custom shapes, with a textured ring, a pointer and an animated number.',
            uses: ['Match a special instrument design', 'Show one percentage with a branded dial'],
            data: 'Give one value from 0 to 100. Everything else in the example is drawing code and image textures.',
            columns: ['Metric', 'Percent'],
            rows: [['Signal quality', 65]],
            kind: 'gauge',
            omits: 'custom textures or pointer shapes',
        },
        'geo-svg-custom-effect': {
            about: 'A drawn site plan replaces the map, and animated custom marks point at named places on it.',
            uses: ['Mark points of interest on a floor or site plan', 'Draw attention to an area of a drawing'],
            data: 'Give coordinates in the units of the SVG drawing and not in degrees. Measure them from the top left corner of its view box, with y increasing downward.',
            columns: ['Place', 'Drawing x', 'Drawing y', 'Visitors'],
            rows: [['Entrance', 120, 640, 420], ['Fountain', 488, 459, 310], ['Tea house', 770, 366, 185], ['East gate', 1180, 540, 260]],
            adapt: 'Drawings cannot serve as a base map, so rank the places by visitors with "bar".',
        },
        'pie-parliament-transition': {
            about: 'Party shares appear as a ring, then regroup into rows of seat dots arranged like a parliament.',
            uses: ['Connect vote share with single seats', 'Show whether a coalition reaches a majority'],
            data: 'Give whole seats per party in seating order from left to right. The seats add up to the size of the chamber, 100 here, and a majority needs 51.',
            columns: ['Party', 'Seats'],
            rows: [['Left', 18], ['Green', 14], ['Center', 31], ['Liberal', 12], ['Conservative', 25]],
            kind: 'donut',
            omits: 'the seat dots or transition',
        },
        'circle-packing-with-d3': {
            about: 'A hierarchy is drawn as circles within circles, laid out by d3 and opened by clicking a parent circle.',
            uses: ['Show nested groups with organic shapes', 'Explore a code base or topic tree'],
            data: 'Give each leaf a dotted path and a size. Circle area shows the size, though the gaps between circles waste space, so a treemap is better for comparing amounts.',
            columns: ['Path', 'Size'],
            rows: [['app.editor.canvas', 420], ['app.editor.toolbar', 160], ['app.server.routes', 280], ['app.server.jobs', 140], ['lib.format.date', 60], ['lib.format.money', 45]],
            kind: 'treemap',
            omits: 'nested circles or zoom and uses flat rectangles',
        },
        'custom-spiral-race': {
            about: 'Bars grow along a spiral track, so the longest one winds around the center more often than the others.',
            uses: ['Animate a race with a wide range of values', 'Make a decorative progress graphic'],
            data: 'Give each competitor a value per step. Distance along a spiral is hard to judge, so print the current values.',
            columns: ['Competitor', 'Step 1', 'Step 2', 'Step 3'],
            rows: [['A', 1.2, 2.9, 5.1], ['B', 0.9, 3.4, 4.6], ['C', 1.6, 2.2, 6.3], ['D', 0.7, 1.9, 3.8]],
            kind: 'bar',
            omits: 'the spiral track or animation',
        },
    },
)

export const graphicExampleDetails = describeExamples(
    {
        uses: ['Decorate or annotate a page', 'Show a loading or title animation'],
        adapt: 'This is an animation and not a data chart, so use text or an image asset for it.',
    },
    {
        'graphic-stroke-animation': {
            about: 'The outline of a word is traced as if by a pen, then the letters fill with color.',
            uses: ['Introduce a title on a landing page', 'Animate a word mark'],
            data: 'The input is a short text and a list of keyframes. Each keyframe gives the share of the animation that has passed, the dash offset of the outline and the fill opacity.',
            columns: ['Keyframe (%)', 'Dash offset', 'Dash length', 'Fill opacity'],
            rows: [[0, 0, 0, 0], [70, 200, 200, 0], [80, 200, 200, 0], [100, 200, 200, 1]],
        },
        'graphic-loading': {
            about: 'A row of small bars pulses in sequence as a custom loading indicator.',
            uses: ['Show that a chart is still loading', 'Replace a default spinner'],
            data: 'Give each bar its position and delay. Evenly spaced delays create the wave. The indicator says nothing about progress, so show a percentage when one is known.',
            columns: ['Bar', 'Offset (px)', 'Delay (ms)'],
            rows: [['Bar 1', 0, 0], ['Bar 2', 20, 200], ['Bar 3', 40, 400], ['Bar 4', 60, 600], ['Bar 5', 80, 800], ['Bar 6', 100, 1000], ['Bar 7', 120, 1200]],
        },
        'graphic-wave-animation': {
            about: 'A field of circles grows and shrinks along moving noise, which looks like waves crossing the page.',
            uses: ['Create an animated background', 'Visualize a scalar field over time'],
            data: 'Each circle takes its radius from a noise function of its column, row and the elapsed time. These rows show the radius on a small grid at a single moment.',
            columns: ['Column', 'Row', 'Radius (px)'],
            rows: range(12, index => [index % 4, Math.floor(index / 4), round(6 + 4 * Math.sin((index % 4) + Math.floor(index / 4) / 2), 1)]),
            adapt: 'The animation is not available. For one moment, label the columns and rows with text and use "heatmap".',
        },
    },
)
