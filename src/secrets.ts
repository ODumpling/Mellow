// Secret environment variables: names live in the workspace, values in the OS credential store
// (server/secrets.ts). Shared by the service and the editor.

import { variablesIn } from './definition.ts'

/** Parts of a variable name that mark it as a secret, e.g. `password`, `api_key`, `cardNumber`. */
const secretPart =
  /^(?:pass|passwd|pwd|passcode|passphrase|\w*password\w*|\w*token\w*|\w*secret\w*|card|cc|cvv|cvc|csc|pin|otp|totp|mfa|auth|credentials?|ssn|iban|apikey|privatekey)$/
const secretPair = /(?:^|_)(?:api|private|access|secret)_?key(?:_|$)/

/** Whether a variable name looks like a secret: password, token, card, API key… */
export function secretLike(name: string) {
  const words = name
    .replace(/([a-z\d])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/\d+/g, '_')
  return secretPair.test(words) || words.split(/_+/).some((part) => secretPart.test(part))
}

export type Migration = { env: string; name: string }

/**
 * Plain-text variables whose names look like secrets, to offer to move to the secret store:
 * built-in environments and variables the tester chose to keep plain (`kept`, `env:name`) excepted.
 */
export function migrationCandidates(
  envs: { id: string; variables?: Record<string, string> }[],
  kept: readonly string[] = [],
  builtIn: readonly string[] = [],
): Migration[] {
  return envs.flatMap((e) =>
    builtIn.includes(e.id)
      ? []
      : Object.keys(e.variables ?? {})
          .filter((name) => secretLike(name) && !kept.includes(e.id + ':' + name))
          .map((name) => ({ env: e.id, name })),
  )
}

/**
 * Secret variables to add to the recording environment: the recorder writes values typed into
 * sensitive fields as `{{name}}` references (server/capture.js), and any other typed text as a
 * literal, so each new name it refers to is a sensitive field's. Names the environment already
 * defines are left as they are, and nothing is added past the 100 variable limit.
 */
export function recordedSecrets(
  env: { variables?: Record<string, string>; secrets?: string[] },
  values: string[],
) {
  const names = variablesIn(...values).filter(
    (name) => !Object.hasOwn(env.variables ?? {}, name) && !env.secrets?.includes(name),
  )
  const count = Object.keys(env.variables ?? {}).length + (env.secrets?.length ?? 0)
  return count + names.length <= 100 ? names : []
}
