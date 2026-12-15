const { tsImport } = require('tsx/esm/api')
// argv: workspace directory, then the label of the OS credential store the main process uses.
Promise.all([
  tsImport('../server/index.ts', __filename),
  tsImport('../server/cloud.ts', __filename),
])
  .then(([{ start }, { electronStore }]) =>
    start(0, process.argv[2], {
      credentials: electronStore(process.parentPort, process.argv[3]),
    }),
  )
  .then(({ origin }) => process.parentPort.postMessage({ origin }))
  .catch((e) => process.parentPort.postMessage({ error: String(e.stack) }))
