const { tsImport } = require('tsx/esm/api')
// argv: workspace directory, then the label of the OS credential store the main process uses.
// Cloud credentials and secret variable values are both kept by the main process (safeStorage).
Promise.all([
  tsImport('../server/index.ts', __filename),
  tsImport('../server/cloud.ts', __filename),
  tsImport('../server/secrets.ts', __filename),
])
  .then(([{ start }, { electronStore }, { electronSecretStore }]) =>
    start(0, process.argv[2], {
      credentials: electronStore(process.parentPort, process.argv[3]),
      secrets: electronSecretStore(process.parentPort, process.argv[3]),
    }),
  )
  .then(({ origin }) => process.parentPort.postMessage({ origin }))
  .catch((e) => process.parentPort.postMessage({ error: String(e.stack) }))
