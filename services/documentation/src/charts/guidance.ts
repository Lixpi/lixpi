// How to read each kind of chart, keyed by Apache category. `area`, `stackedBar`
// and `donut` are template kinds that read differently from their category.
export const chartInterpretations: Record<string, string> = {
    line: 'Follow each line from left to right. A steeper line means a faster change, and the distance between two lines shows how far apart the series are. Check whether the value axis starts at zero before judging the size of a change.',
    area: 'Read the upper edge of each area as a line. In this template the areas overlap and are not added together, so an area behind another one still starts at zero.',
    bar: 'Compare the ends of the bars along the shared axis. Bars that start at zero show relative size directly, so a bar twice as long is twice the value. Look for the largest gaps before the small differences.',
    stackedBar: 'The full bar is the total for its category. The segment next to the axis is the easiest to compare across bars, because the other segments start at different heights.',
    pictorialBar: 'Read the length or the number of repeated symbols, not their area. A symbol that grows in both directions makes a difference look larger than it is.',
    candlestick: 'The body runs from the opening to the closing price, and the thin lines reach the low and the high. A long body means a decisive move. Check which color marks a rise, because markets use opposite conventions.',
    themeRiver: 'The width of a band at one date is its value. The position above or below the center has no meaning, so compare widths and watch where a band swells or narrows.',
    calendar: 'Each cell is one day, and its color or symbol carries the value. Look along weekdays for weekly habits and across months for seasons. An empty cell can mean missing data instead of zero.',
    pie: 'Each slice is a share of the whole. Compare the largest slices first and read the labels when two slices look similar, because angles are hard to rank by eye.',
    donut: 'Read the arc length of each segment as its share of the whole. The hole carries no value, and close segments need their labels to be ranked.',
    sunburst: 'The inner ring holds the top level, and each outer ring divides the segment beneath it. Compare segments within one ring, and follow a segment outward to see what it consists of.',
    treemap: 'The area of a rectangle is its value, and nested rectangles belong to the group around them. Start with the largest areas. Use the labels for close values, because areas with different shapes are hard to compare.',
    funnel: 'Each band is one stage, and its width is the amount that reached it. The step between two bands is the loss at that stage, so look for the largest step.',
    gauge: 'The pointer or the filled arc shows one value within a fixed range. Check both ends of the range first, then see which part of the scale the value falls in.',
    scatter: 'Each point is one observation. A rising or falling cloud suggests a relationship, a tight cloud suggests a strong one, and isolated points deserve a closer look. A pattern does not prove that one measure causes the other.',
    heatmap: 'Each cell is a pair of categories or positions, and its color is the value. Use the color scale to tell high from low, then look for rows, columns or blocks that stand out.',
    boxplot: 'The box holds the middle half of the observations, and the line inside it is the median. The whiskers show the range the chart was given. A longer box or whisker means more variation.',
    radar: 'Each spoke is one measure, and each outline is one subject. Compare outlines along a single spoke and check its maximum, because spokes can use different scales. The enclosed area has no exact meaning.',
    parallel: 'Each vertical axis is one measure, and each line is one observation. Lines that stay together describe similar observations, and lines that cross between two axes suggest a tradeoff between them.',
    matrix: 'Find a value by its row and column headings. Compare cells along one row or one column, and check whether cells share a scale before comparing small charts drawn inside them.',
    graph: 'Points are entities, and lines are the connections between them. Look for points with many connections and for groups that are joined by only a few lines. In most layouts the distance between points is not a measurement.',
    sankey: 'The width of a link is the amount moving between two steps. Follow the widest links first, then compare what enters a step with what leaves it to find where the amount splits or ends.',
    chord: 'The outer arcs are groups, and the ribbons are flows between them. A wide ribbon is a large flow. Compare its width at both ends to see whether the exchange is balanced.',
    tree: 'Start at the root and follow the branches. Items at the same depth are at the same level. The length of a branch usually comes from the layout and carries no value.',
    map: 'Color or symbols show the value of each place. Large regions attract attention even when their value is small, so read the scale and compare rates when populations differ.',
    map3D: 'The height or color of a region is its value. Tall regions can hide the ones behind them, so rotate the original example or read the values before ranking regions.',
    geo3D: 'The surface gives the location, and the height, color or marks on it give the value. Perspective makes near objects look larger, so compare exact values where the difference matters.',
    globe: 'Marks sit at their real longitude and latitude. Only one half of the globe is visible at a time, so a pattern may continue on the far side.',
    lines3D: 'Each arc connects a start and an end location. Dense bundles show busy routes. The height of an arc usually separates routes visually and is not an altitude.',
    linesGL: 'Many faint routes build up into brighter paths where they overlap. Read the bright paths as frequent routes, and do not try to follow single lines.',
    flowGL: 'Moving particles follow the direction of the field, and speed or color shows its strength. Look for places where paths meet, separate or circle.',
    bar3D: 'The floor position gives two categories or coordinates, and the height is the value. Front bars can hide back ones, so use the color scale or the table for exact comparisons.',
    line3D: 'The line connects ordered points in three dimensions. Follow it from its first point, and remember that a flat view can make distant parts look close together.',
    scatter3D: 'Each point has three measured values, and color or size may add another. Clusters and gaps are the main thing to look for. One viewing angle can hide a pattern or create a false one.',
    surface: 'Height is the value at each pair of x and y positions. Peaks, valleys and ridges show where the value changes, and a steep slope means that a small change in position has a large effect.',
    scatterGL: 'Read density before single points. Bright or crowded areas hold many observations, and the outline of the cloud shows the range of the data.',
    graphGL: 'Look for clusters and for the links that join them. Single nodes are hard to read at this size, and the layout places related nodes together without measuring an exact distance.',
    custom: 'Start with the axes and the description to learn what one shape stands for. Then check which of its position, length, color or angle carries a value.',
    graphic: 'These drawings explain or decorate a view. Treat a shape as data only when the description ties its position or size to a value.',
    dataset: 'Pick one row of the table and find its mark in the chart. That shows which columns set the position, size and color, and the rest of the chart follows the same mapping.',
    other: 'Most of these examples demonstrate one setting, such as a label position, a zoom control or an accessible pattern. Look for the effect of that setting before reading the values, which are often placeholders.',
}

export type TemplateGuide = {
    description: string
    useCases: readonly string[]
    // A request that can be given to an agent as written.
    instructions: string
}

// Keyed by template kind. Each request matches the template's sample data.
export const templateGuides: Record<string, TemplateGuide> = {
    line: {
        description: 'A line chart shows how one or more values change across an ordered sequence, usually time. Each numeric column becomes a line, and a missing value leaves a gap.',
        useCases: [
            'Follow orders, revenue or traffic by month.',
            'Compare the trends of two or more channels.',
            'Find the date when a measure started to rise or fall.',
        ],
        instructions: 'Draw a line chart of orders by month. Put the month in the first column and each sales channel in its own numeric column. Keep the rows in date order and use null for a missing value so the line shows a gap.',
    },
    bar: {
        description: 'A bar chart compares amounts across categories. Each numeric column becomes a set of bars, placed side by side within every category.',
        useCases: [
            'Compare sales between products or channels.',
            'Rank teams, regions or suppliers.',
            'Set planned amounts beside actual ones.',
        ],
        instructions: 'Draw a bar chart that compares online and retail orders for each month. Put the month in the first column and each channel in its own numeric column. Use the same unit in every numeric column.',
    },
    area: {
        description: 'An area chart is a line chart with the space below each line filled, which gives more weight to volume. The series overlap and are not added together.',
        useCases: [
            'Show the volume of website traffic over time.',
            'Emphasize growth in storage or energy use.',
            'Compare two series whose sizes differ clearly.',
        ],
        instructions: 'Draw an area chart of monthly traffic from direct visits and search. Put the month in the first column and keep the rows in date order. Use no more than three series, because the areas overlap.',
    },
    stackedBar: {
        description: 'A stacked bar chart places the parts of each category on top of each other, so one bar shows both the total and its composition.',
        useCases: [
            'Show total orders and the share of each channel.',
            'Break monthly costs down by department.',
            'See whether growth comes from one part or from all of them.',
        ],
        instructions: 'Draw a stacked bar chart of monthly orders split into online and retail. Put the month in the first column and each part in its own numeric column. Use parts that share a unit and add up to a meaningful total, without negative values.',
    },
    pie: {
        description: 'A pie chart divides one total into slices. It works best with a few parts whose sizes differ clearly.',
        useCases: [
            'Show how a budget is divided.',
            'Present the answers to a single-choice question.',
            'Show which service causes most of a bill.',
        ],
        instructions: 'Draw a pie chart of cloud costs by service. Give each service one row with its name and cost. Make sure the rows cover the whole total, and combine very small costs into one row named Other.',
    },
    donut: {
        description: 'A doughnut chart divides one total into the segments of a ring. It holds the same data as a pie chart and suits a small set of shares.',
        useCases: [
            'Show the cost split on a dashboard.',
            'Compare the market shares of a few suppliers.',
            'Show completed, active and waiting work.',
        ],
        instructions: 'Draw a doughnut chart of cloud costs by service, using the chart kind donut. Give each service one row with its name and cost. Keep it to about six rows and combine the rest into one row named Other.',
    },
    scatter: {
        description: 'A scatter chart places each observation by two numeric measures. It shows whether the measures move together and which observations fall outside the pattern.',
        useCases: [
            'Check whether latency rises with load.',
            'Compare price with units sold.',
            'Find unusual measurements before calculating an average.',
        ],
        instructions: 'Draw a scatter chart of response time against load. Put the number of requests in the first column and the milliseconds in the second, with one row for each measurement. Describe the relationship you see without claiming that one causes the other.',
    },
    funnel: {
        description: 'A funnel chart shows how an amount shrinks across the stages of a process. Bands are drawn from the largest to the smallest amount.',
        useCases: [
            'Find where visitors leave a signup process.',
            'Follow sales leads from contact to contract.',
            'Track applicants through the hiring stages.',
        ],
        instructions: 'Draw a funnel chart of conversion from visits to trials to purchases. Give each stage one row in process order, and count the same group of people at every stage. Point out the stage with the largest loss.',
    },
    gauge: {
        description: 'A gauge shows one percentage on a scale from 0 to 100. It suits a status that a reader checks at a glance.',
        useCases: [
            'Show how much capacity is used.',
            'Report progress toward completion.',
            'Show the current share of a service target.',
        ],
        instructions: 'Draw a gauge of used capacity at 68 percent. Provide exactly one row with a label and a number from 0 to 100. State the target or limit in your reply, because this chart does not draw one.',
    },
    treemap: {
        description: 'A treemap fills a rectangle with one tile per item, and the area of a tile is its value. It has room for more items than a pie chart.',
        useCases: [
            'See which services dominate a large bill.',
            'Compare storage use across many folders.',
            'Show the size of many product categories in one view.',
        ],
        instructions: 'Draw a treemap of cloud costs by service. Give each service one row with its name and a nonnegative cost. Include every service that belongs to the total, and use short names that fit inside the tiles.',
    },
    heatmap: {
        description: 'A heatmap colors a grid of two categories by a third, numeric value. It reveals busy and quiet combinations that are hard to see in a table.',
        useCases: [
            'Find the busiest support shifts of the week.',
            'Compare error counts by service and hour.',
            'Show attendance by class and weekday.',
        ],
        instructions: 'Draw a heatmap of support tickets by day and shift. Use one row for each combination, with the day, the shift and the ticket count. Include combinations with zero tickets so they are not mistaken for missing data.',
    },
    radar: {
        description: 'A radar chart draws the scores of each subject around a center, with one spoke for each measure. It shows the shape of a profile for a few subjects.',
        useCases: [
            'Compare the quality scores of two teams.',
            'Review the strengths and weaknesses of a product.',
            'Set a candidate beside the required skills.',
        ],
        instructions: 'Draw a radar chart that compares the quality scores of teams A and B for speed, accuracy, coverage and reliability. Give each team one row and each measure one numeric column. Use one scoring scale, with a higher score always meaning better.',
    },
    candlestick: {
        description: 'A candlestick chart summarizes the prices of each period with four numbers: the open, the close, the low and the high.',
        useCases: [
            'Review the daily price range of a share.',
            'Compare calm and volatile trading periods.',
            'Find days that closed far from their opening price.',
        ],
        instructions: 'Draw a candlestick chart of daily prices. Use the columns day, open, close, low and high in exactly that order, with one row for each trading day in date order. Check that no low is above the open or close and that no high is below them.',
    },
    boxplot: {
        description: 'A box plot summarizes a distribution with its minimum, lower quartile, median, upper quartile and maximum. It compares the spread of several groups without showing every observation.',
        useCases: [
            'Compare response times between regions.',
            'See which process gives the most consistent results.',
            'Compare salary ranges between roles.',
        ],
        instructions: 'Draw a box plot of response times by region. Calculate the minimum, lower quartile, median, upper quartile and maximum for each region, and put them in that order after the region name. State how many measurements each region has.',
    },
    sankey: {
        description: 'A Sankey chart shows amounts moving between steps, with wider links for larger amounts. The flow runs in one direction and cannot loop back.',
        useCases: [
            'Follow trial users to paid and free plans.',
            'Trace a budget from its sources to its uses.',
            'Show how energy is converted and used.',
        ],
        instructions: 'Draw a Sankey chart of trial conversion. Use one row for each link, with the source, the target and the number of people. Do not create a loop, and check that the amount entering each middle step equals the amount leaving it.',
    },
    graph: {
        description: 'A network chart draws entities as points and their connections as lines. This template arranges the points in a circle and accepts connections that form loops.',
        useCases: [
            'Show which channels lead customers to a product.',
            'Map the dependencies between services.',
            'Show who works with whom on a project.',
        ],
        instructions: 'Draw a network chart of customer journeys, using the chart kind graph. Use one row for each connection, with the source, the target and its count. Spell each name the same way in every row so that it stays one point.',
    },
    parallel: {
        description: 'A parallel coordinates chart gives every measure its own vertical axis and draws each observation as a line across them. It compares observations on several measures with different units.',
        useCases: [
            'Compare models by speed, quality and cost.',
            'Weigh suppliers on several requirements.',
            'Find options that are strong on one measure and weak on another.',
        ],
        instructions: 'Draw a parallel coordinates chart that compares models A, B and C by speed, quality and cost. Give each model one row and each measure one numeric column. Say for each measure whether a high or a low value is better.',
    },
}
