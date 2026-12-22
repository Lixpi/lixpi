import { select } from 'd3-selection'
import { connectComposition } from '../../../../../canvas-components/src/frontend/nodes/composition-frame-sdk.ts'

const guest = await connectComposition({ capabilities: ['state'] })
const app = select(document.getElementById('app')!)
const initial = Number(guest.configuration.initial ?? 0)
let count = typeof guest.state === 'number' ? guest.state : initial
const label = app
    .append('p')
    .attr('role', 'status')
    .attr('aria-live', 'polite')
const render = () => label.text(`Count: ${count}`)
app.append('button')
    .attr('type', 'button')
    .text('Increment')
    .on('click', () => {
        count += 1
        render()

        if (guest.can('state'))
            guest.setState(count)
    })
render()
guest.autoResize(document.getElementById('app')!)
