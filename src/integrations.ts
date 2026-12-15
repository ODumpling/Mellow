import { z } from 'zod'
import type { Role } from './cloud.ts'

// Browser-safe shared types and validation schemas for Mellow Cloud Web App,
// personal/CI API tokens, sign-up, and GitHub / Azure DevOps integrations.

export type AuthConfig = {
  allowRegistration: boolean
  lockedByEnv: boolean
}

export const adminSettingsInput = z
  .object({
    allowRegistration: z.boolean(),
  })
  .strict()

export const signUpInput = z
  .object({
    name: z.string().trim().min(1, 'Enter your name').max(150),
    email: z.email('Enter a valid email').trim().toLowerCase(),
    password: z.string().min(12, 'Use at least 12 characters').max(200),
    projectName: z.string().trim().min(1, 'Enter a project name').max(120),
  })
  .strict()
export type SignUpInput = z.infer<typeof signUpInput>

export type UserProject = {
  id: string
  name: string
  role: Role
}

export const createApiTokenInput = z
  .object({
    name: z.string().trim().min(1, 'Enter a token name').max(80),
  })
  .strict()

export type ApiTokenInfo = {
  id: string
  name: string
  prefix: string
  created: number
  lastUsed: number | null
  revoked: number | null
}

// --- SCM Integrations (GitHub & Azure DevOps) ----------------------------------------------------

export const integrationProviders = ['github', 'azure_devops'] as const
export type IntegrationProvider = (typeof integrationProviders)[number]

export const githubTriggerEvents = ['push', 'pull_request', 'workflow_dispatch'] as const
export type GitHubTriggerEvent = (typeof githubTriggerEvents)[number]

export const azureDevOpsTriggerEvents = [
  'git.push',
  'git.pullrequest.created',
  'git.pullrequest.updated',
  'build.complete',
] as const
export type AzureDevOpsTriggerEvent = (typeof azureDevOpsTriggerEvents)[number]

const branchPattern = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[A-Za-z0-9._/*-]+$/, 'Branch patterns use letters, digits, ., _, -, / and *')

const baseApiUrl = z
  .url({ protocol: /^https?$/ })
  .refine((v) => {
    const u = new URL(v)
    return !u.username && !u.password && !u.search && !u.hash
  }, 'Use an API base URL without credentials, query or fragment')

const sharedTargetFields = {
  defaultBranch: z.string().trim().min(1).max(120).default('main'),
  suiteId: z.uuid().nullable().optional(),
  testId: z.string().trim().min(1).max(100).nullable().optional(),
  environmentId: z.uuid().nullable().optional(),
  branches: z.array(branchPattern).max(30).default([]),
  postCommitStatus: z.boolean().default(true),
  commentOnPr: z.boolean().default(true),
}

export const githubConfigSchema = z
  .object({
    owner: z.string().trim().min(1, 'Enter the GitHub owner or organization').max(100),
    repo: z.string().trim().min(1, 'Enter the repository name').max(100),
    apiBaseUrl: baseApiUrl.default('https://api.github.com'),
    triggerOn: z.array(z.enum(githubTriggerEvents)).default(['push', 'pull_request']),
    createIssueOnFailure: z.boolean().default(false),
    ...sharedTargetFields,
  })
  .strict()
export type GitHubConfig = z.infer<typeof githubConfigSchema>

export const azureDevOpsConfigSchema = z
  .object({
    organization: z.string().trim().min(1, 'Enter the Azure DevOps organization').max(100),
    project: z.string().trim().min(1, 'Enter the Azure DevOps project').max(100),
    repository: z.string().trim().min(1, 'Enter the repository name or ID').max(120),
    apiBaseUrl: baseApiUrl.default('https://dev.azure.com'),
    triggerOn: z
      .array(z.enum(azureDevOpsTriggerEvents))
      .default(['git.push', 'git.pullrequest.created', 'git.pullrequest.updated']),
    publishTestResults: z.boolean().default(true),
    createWorkItemOnFailure: z.boolean().default(false),
    ...sharedTargetFields,
  })
  .strict()
export type AzureDevOpsConfig = z.infer<typeof azureDevOpsConfigSchema>

export const integrationInputSchema = z.discriminatedUnion('provider', [
  z
    .object({
      provider: z.literal('github'),
      name: z.string().trim().min(1, 'Enter an integration name').max(120),
      enabled: z.boolean().default(true),
      config: githubConfigSchema,
      /** Personal Access Token or fine-grained token. Omit on update to keep existing token. */
      token: z.string().trim().max(500).optional(),
    })
    .strict(),
  z
    .object({
      provider: z.literal('azure_devops'),
      name: z.string().trim().min(1, 'Enter an integration name').max(120),
      enabled: z.boolean().default(true),
      config: azureDevOpsConfigSchema,
      /** Azure DevOps PAT. Omit on update to keep existing token. */
      token: z.string().trim().max(500).optional(),
    })
    .strict(),
])
export type IntegrationInput = z.infer<typeof integrationInputSchema>

export const integrationTriggerSchema = z
  .object({
    branch: z.string().trim().min(1).max(120).optional(),
    commitSha: z.string().trim().min(4).max(64).optional(),
    prNumber: z.number().int().min(1).optional(),
    commitMessage: z.string().trim().max(300).optional(),
  })
  .strict()
export type IntegrationTriggerInput = z.infer<typeof integrationTriggerSchema>

export type Integration = {
  id: string
  provider: IntegrationProvider
  name: string
  enabled: boolean
  config: GitHubConfig | AzureDevOpsConfig
  hasToken: boolean
  tokenHint: string | null
  webhookSecretPrefix: string
  webhookUrl: string
  lastEventAt: number | null
  lastStatus: 'ok' | 'ignored' | 'failed' | null
  lastError: string | null
  created: number
  updated: number
}

export type IntegrationCreated = Integration & {
  /** Shown once on creation or secret rotation. */
  webhookSecret: string
}

export type IntegrationDelivery = {
  id: string
  integrationId: string
  direction: 'inbound' | 'outbound'
  eventType: string
  deliveryId: string | null
  status: 'ok' | 'ignored' | 'failed'
  runId: string | null
  summary: string
  payload: Record<string, unknown>
  created: number
}

export type RunSource = {
  runId: string
  integrationId: string | null
  provider: IntegrationProvider
  repo: string
  branch: string | null
  commitSha: string | null
  prNumber: number | null
  actor: string | null
  commitMessage: string | null
  commitUrl: string | null
  notifiedAt: number | null
}

export type ConnectionTestResult = {
  ok: boolean
  message: string
  repository?: {
    name: string
    fullName: string
    defaultBranch?: string
    url?: string
    private?: boolean
  }
}

export type PipelineSnippet = {
  provider: IntegrationProvider
  filename: string
  language: 'yaml'
  yaml: string
  notes: string[]
}
