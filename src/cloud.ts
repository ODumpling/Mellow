import { z } from 'zod'
import { definition } from './definition.ts'
import { changeSummary, type VersionInfo } from './publishing.ts'

// Wire format between the desktop app and the cloud API (cloud/). Browser-safe: no Node imports.
// Only published versions sync. Drafts stay in the local workspace.

/** A published version as uploaded to the cloud: a complete definition plus its lineage. */
export const uploadedVersion = definition.extend({
  test: z.string().min(1).max(100),
  number: z.number().int().min(1),
  summary: changeSummary,
  created: z.number(),
  revision: z.number().int().min(0),
  base: z.number().int().min(1).optional(),
})

/** A test as the cloud knows it: its latest name and published versions, newest first. */
export type CloudTest = { id: string; name: string; latest: number; versions: VersionInfo[] }

/** A suite: an ordered list of tests, each pinned to a version or following the latest. */
export const suiteInput = z.object({
  name: z.string().trim().min(1).max(150),
  tests: z
    .array(z.object({ test: z.string().min(1), version: z.number().int().min(1).optional() }))
    .max(500),
})
export type Suite = z.infer<typeof suiteInput> & { id: string; created: number; updated: number }

/** Cloud connection as the desktop service reports it. The token itself never reaches the UI. */
export type CloudStatus = {
  url?: string
  project?: string
  /** Where the token is kept, e.g. "macOS Keychain (Electron safeStorage)". */
  store: string
  /** False for the plain-file and in-memory fallbacks used outside Electron. */
  secure: boolean
}

/** A cloud test with how each version relates to the local workspace. */
export type CloudListing = CloudTest & { local?: number; pulled: number[] }

/** Outcome of uploading a version after publishing. */
export type Upload = { ok: true; status: 'uploaded' | 'exists' } | { ok: false; message: string }
