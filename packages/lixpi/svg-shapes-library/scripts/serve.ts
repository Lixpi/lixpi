import { resolve } from 'node:path'
import { createShapeAssetServer } from '../src/http-server.ts'

const root = resolve(process.env.SHAPES_LIBRARY_ROOT ?? '/library')
const port = Number(process.env.PORT ?? 3004)
createShapeAssetServer(root).listen(port, '0.0.0.0')
