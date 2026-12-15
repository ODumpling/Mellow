import { remoteBackend, apiUrl } from './remotebackend.ts'
import { fingerprintKey } from './secrets.ts'
import { startWorkers } from './worker.ts'

// `npm run worker:remote` runs CLOUD_WORKERS (default 1) customer-hosted workers (#41). They reach
// the cloud only through outbound HTTPS to MELLOW_API_URL with the worker token
// MELLOW_WORKER_TOKEN, and claim only that token's project and pool. No database or storage
// credentials. Secret references resolve from this process's environment
// (MELLOW_SECRET_<PROJECT>__<NAME>); only HMAC fingerprints (MELLOW_FINGERPRINT_KEY) are sent.

async function main() {
  const url = apiUrl(process.env.MELLOW_API_URL)
  const token = process.env.MELLOW_WORKER_TOKEN
  if (!token) throw Error('Set MELLOW_WORKER_TOKEN to a worker token of the pool (mlwk_…)')
  // Fail at start rather than on the first job with secrets. A missing key is allowed (the pool may
  // have no secrets) and startWorkers warns; it is never generated here, since workers that
  // compare fingerprints must share one key.
  if (process.env.MELLOW_FINGERPRINT_KEY) fingerprintKey()
  const backend = await remoteBackend({ url, token })
  const workers = startWorkers(Number(process.env.CLOUD_WORKERS || 1), {
    backend,
    evidenceMaxBytes: backend.evidenceMaxBytes,
  })
  console.log(
    'Mellow remote workers for pool ' +
      backend.scope.pool +
      ' of project ' +
      backend.scope.project +
      ' at ' +
      url +
      ': ' +
      workers.map((w) => w.name).join(', '),
  )
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, async () => {
      await Promise.all(workers.map((w) => w.stop()))
      process.exit(0)
    })
}

main().catch((e) => {
  console.error((e as Error).message)
  process.exit(1)
})
