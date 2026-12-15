import type { AttemptProgress } from '../src/cloud.ts'
import type { Version } from '../src/publishing.ts'
import type { AttemptState } from './attempts.ts'
import type { EvidenceUpload } from './bundle.ts'
import type { EnvironmentSnapshot } from './environments.ts'
import type { Job, RunTarget, WorkerPool } from './queue.ts'

// Everything a worker (cloud/worker.ts) needs from the cloud, behind one interface. The worker
// loop runs a job in a browser; the backend claims it, keeps its lease and records what happened.
// dbBackend (cloud/dbbackend.ts) talks to PostgreSQL and the object store directly, for in-process
// workers and `npm run cloud:worker`. remoteBackend (cloud/remotebackend.ts) does the same over
// HTTPS with a worker token (cloud/routes/worker.ts), so a customer-hosted worker never holds
// database or storage credentials.
// Secret values never cross this interface: the backend returns references (loadRevision) and
// the worker resolves them with its own SecretProvider, reporting only fingerprints.

export type { EnvironmentSnapshot, EvidenceUpload, Job, RunTarget, WorkerPool }

/** What a worker asks for when it claims a job. */
export type ClaimRequest = {
  /** Unique worker name, recorded on the claimed attempt. */
  worker: string
  /** Runner and browser versions, e.g. `mellow/1.2.0 chromium/140.0`. */
  runner: string
  /** Claim only this customer pool's jobs. Default: hosted, jobs without a pool. A remote backend
   * ignores it: its worker token names the pool. */
  pool?: WorkerPool | null
}

export type HeartbeatResult = {
  /** False when the worker no longer holds the job or its lease expired: it must stop. */
  held: boolean
  /** Whether a cancel was requested, when the backend knows it already. Undefined makes the worker
   * ask cancelRequested(). */
  cancelRequested?: boolean
}

export type FinishState = Extract<
  AttemptState,
  'passed' | 'failed' | 'cancelled' | 'infrastructure_error'
>

/** Notifications that an attempt of a run changed, e.g. that a cancel was requested. */
export type RunListener = {
  subscribe(runId: string, fn: () => void): () => void
  close(): Promise<void>
}

export interface WorkerBackend {
  /** How long a claim lasts without a heartbeat. */
  readonly leaseMs: number
  /** Preferred heartbeat interval, e.g. shorter for a backend that learns of cancels only from
   * heartbeats. Default a third of the lease. */
  readonly heartbeatMs?: number
  /** Claim the next job this worker may run, or undefined when none is free. */
  claim(request: ClaimRequest): Promise<Job | undefined>
  /** Extend the worker's lease on the job. */
  heartbeat(job: Job, worker: string): Promise<HeartbeatResult>
  /** Record that execution began, before the first step. False: the worker must not execute it
   * (lease lost, attempt no longer running, or a cancel was requested). */
  stepStarted(job: Job, worker: string): Promise<boolean>
  /** Record live step progress of the running attempt. */
  progress(job: Job, progress: AttemptProgress): Promise<void>
  /** Record the fingerprints (never values) of the secrets the attempt resolved. */
  fingerprints(job: Job, fingerprints: Record<string, string>): Promise<void>
  /** Report the attempt's outcome. False when the worker no longer holds the job. */
  finish(
    job: Job,
    worker: string,
    state: FinishState,
    fields?: { error?: string | null; result?: unknown },
  ): Promise<boolean>
  /** Give up the job, e.g. when shutting down. Retried when no step started. */
  interrupt(job: Job, worker: string, error?: string): Promise<boolean>
  /** Interrupt attempts whose lease expired. Returns how many. A backend that cannot reap (a
   * remote worker; the cloud reaps) returns 0. */
  reap(): Promise<number>
  /** States of the attempts among the given IDs that the backend knows (temp-dir sweep). */
  states(attemptIds: string[]): Promise<Map<string, AttemptState>>
  /** Whether a cancel was requested for the attempt. */
  cancelRequested(job: Job): Promise<boolean>
  /** Prompt notifications of run changes, one listener per worker. Without them the worker relies
   * on heartbeats and step boundaries to notice a cancel. */
  notifications?(): RunListener
  /** The job's pinned published test version, or undefined when it no longer exists. */
  loadTest(job: Job): Promise<Version | undefined>
  /** The job's pinned environment revision, with secret references unresolved. Only called for a
   * job with an environment. */
  loadRevision(job: Job): Promise<EnvironmentSnapshot>
  /** Store an attempt's evidence bundle, built by the worker. Without it no evidence is kept. */
  uploadEvidence?(job: Job, upload: EvidenceUpload): Promise<void>
}
