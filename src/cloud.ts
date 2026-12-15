import { z } from 'zod'
import { definition, variableName } from './definition.ts'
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

/** Host patterns a worker may reach: `example.com` or `*.example.com` (any subdomain). */
export const hostPattern = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*$/,
    'Allowed hosts look like example.com or *.example.com, without scheme or port',
  )

/**
 * A secret reference: `<provider>:<key>`, e.g. `env:STAGING_PASSWORD`, which the worker resolves
 * when a run executes. Anything else is refused so secret values are never stored.
 */
export const secretRef = z
  .string()
  .trim()
  .regex(
    /^(env:[A-Za-z_][A-Za-z0-9_]{0,127}|[a-z][a-z0-9-]{1,30}:[A-Za-z0-9_][A-Za-z0-9_./-]{0,199})$/,
    'Enter a secret reference such as env:STAGING_PASSWORD, never the secret itself',
  )

/** A cloud environment as created or replaced. Every change writes a new revision. */
export const environmentInput = z
  .object({
    name: z.string().trim().min(1).max(80),
    baseUrl: z.url({ protocol: /^https?$/ }).refine((v) => {
      const u = new URL(v)
      return !u.username && !u.password && !u.search && !u.hash
    }, 'Use a base URL without credentials, query or fragment'),
    /** Hosts besides the base URL's that a run may reach. */
    allowedHosts: z.array(hostPattern).max(50).default([]),
    /** Plain values for `{{name}}` references. Use secrets for anything sensitive. */
    variables: z
      .record(variableName, z.string().max(4000))
      .refine((v) => Object.keys(v).length <= 100, 'Use up to 100 variables')
      .default({}),
    /** `{{name}}` references resolved from a secret store on the worker, by reference. */
    secrets: z
      .record(variableName, secretRef)
      .refine((v) => Object.keys(v).length <= 50, 'Use up to 50 secrets')
      .default({}),
    testData: z
      .object({
        name: z.string().trim().min(1).max(80),
        data: z.json().optional(),
      })
      .strict()
      .nullable()
      .default(null),
  })
  .strict()
  .refine(
    (e) => !Object.keys(e.secrets).some((k) => k in e.variables),
    'A name cannot be both a variable and a secret',
  )
export type EnvironmentInput = z.infer<typeof environmentInput>

/** One immutable revision of an environment. */
export type EnvironmentRevision = EnvironmentInput & { revision: number; created: number }
/** An environment with its current revision. */
export type CloudEnvironment = EnvironmentRevision & { id: string }

/** Where a run will go, shown before it starts. Lists secret names and references, never values. */
export type ResolvedDestination = {
  environment: string
  name: string
  revision: number
  /** True when this is the environment's current revision. */
  current: boolean
  baseUrl: string
  /** The base URL's host plus the allowed hosts. Everything else is blocked. */
  allowedHosts: string[]
  variables: string[]
  secrets: { name: string; ref: string; resolved: 'at execution' }[]
  testData: string | null
}
