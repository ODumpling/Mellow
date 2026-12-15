import { useState } from 'react'
import { KeyRound, LockKeyhole, X } from 'lucide-react'
import { variableName } from './definition'
import { secretLike, type Migration } from './secrets'
import type { Env } from './model'

/** Secret values typed in the editor, unsaved: text sets or replaces a value, null clears it. */
export type SecretEdits = Record<string, string | null>

/** Where secret values are kept, as reported by the service. */
export type SecretStoreInfo = { label: string; secure: boolean }

/**
 * Secret variables of the environment being edited. Saved values never come back from the
 * service: a saved secret shows Set with Replace and Clear, never its value.
 */
export function SecretVariables({
  names,
  set,
  edits,
  plain,
  store,
  change,
  makeSecret,
}: {
  names: string[]
  /** Saved secrets that have a value. */
  set: string[]
  edits: SecretEdits
  /** Plain variables in the editor, which can be made secret. */
  plain: string[]
  store?: SecretStoreInfo
  change: (names: string[], edits: SecretEdits) => void
  makeSecret: (name: string) => void
}) {
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const [chosen, choose] = useState('')
  const [problem, setProblem] = useState('')
  const pick = plain.includes(chosen) ? chosen : (plain.find(secretLike) ?? plain[0] ?? '')
  const edit = (key: string, next: string | null | undefined) => {
    const rest = { ...edits }
    if (next === undefined) delete rest[key]
    else rest[key] = next
    change(names, rest)
  }
  function add() {
    const parsed = variableName.safeParse(name.trim())
    if (!parsed.success) return setProblem(parsed.error.issues[0].message)
    if (names.includes(parsed.data)) return setProblem(parsed.data + ' is already a secret')
    if (plain.includes(parsed.data))
      return setProblem(parsed.data + ' is a plain variable. Make it secret below.')
    setProblem('')
    change([...names, parsed.data], value ? { ...edits, [parsed.data]: value } : edits)
    setName('')
    setValue('')
  }
  return (
    <div className="secrets">
      <p>Secret variables</p>
      {names.length > 0 && (
        <ul>
          {names.map((key) => {
            const pending = edits[key]
            const saved = set.includes(key)
            return (
              <li key={key}>
                <code>{key}</code>
                {typeof pending === 'string' ? (
                  <input
                    type="password"
                    autoComplete="new-password"
                    aria-label={'Value of ' + key}
                    placeholder={saved ? 'New value' : 'Value'}
                    autoFocus
                    value={pending}
                    onChange={(e) => edit(key, e.target.value)}
                  />
                ) : (
                  <span className={'badge ' + (saved && pending !== null ? 'lime' : 'neutral')}>
                    {pending === null ? 'Cleared on save' : saved ? 'Set' : 'Not set'}
                  </span>
                )}
                <span className="grow" />
                {typeof pending === 'string' || pending === null ? (
                  <button type="button" onClick={() => edit(key, undefined)}>
                    Undo
                  </button>
                ) : saved ? (
                  <>
                    <button type="button" onClick={() => edit(key, '')}>
                      Replace
                    </button>
                    <button type="button" onClick={() => edit(key, null)}>
                      Clear
                    </button>
                  </>
                ) : (
                  <button type="button" onClick={() => edit(key, '')}>
                    Set
                  </button>
                )}
                <button
                  type="button"
                  title={'Remove ' + key}
                  aria-label={'Remove ' + key}
                  onClick={() => {
                    const rest = { ...edits }
                    delete rest[key]
                    change(
                      names.filter((n) => n !== key),
                      rest,
                    )
                  }}
                >
                  <X />
                </button>
              </li>
            )
          })}
        </ul>
      )}
      <div className="row">
        <input
          aria-label="Secret name"
          placeholder="password"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <input
          type="password"
          autoComplete="new-password"
          aria-label="Secret value"
          placeholder="Value"
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        <button type="button" disabled={!name.trim()} onClick={add}>
          <KeyRound /> Add secret
        </button>
      </div>
      {plain.length > 0 && (
        <div className="row">
          <select
            aria-label="Plain variable to make secret"
            value={pick}
            onChange={(e) => choose(e.target.value)}
          >
            {plain.map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
          <button type="button" onClick={() => pick && makeSecret(pick)}>
            <LockKeyhole /> Make secret
          </button>
        </div>
      )}
      {problem && <p className="stop">{problem}</p>}
      <label>
        Steps use {'{{name}}'} as for plain variables. Values are never shown after saving and are
        redacted from runs. Kept in {store?.label ?? 'the secret store'}.
      </label>
    </div>
  )
}

/** Offer to move plain-text variables that look like secrets to the secret store. */
export function SecretMigration({
  migrations,
  envs,
  store,
  migrate,
  keep,
}: {
  migrations: Migration[]
  envs: Env[]
  store?: SecretStoreInfo
  migrate: () => void
  keep: () => void
}) {
  if (!migrations.length) return null
  const named = migrations.map(
    (m) => (envs.find((e) => e.id === m.env)?.name ?? m.env) + ' · ' + m.name,
  )
  return (
    <div className="tip row">
      <LockKeyhole />
      <div className="grow">
        <strong>
          {migrations.length === 1
            ? 'A plain-text variable looks like a secret'
            : migrations.length + ' plain-text variables look like secrets'}
        </strong>
        <p>
          {named.join(', ')}. Make {migrations.length === 1 ? 'it' : 'them'} secret to keep the
          value in {store?.label ?? 'the secret store'} instead of the workspace.
        </p>
      </div>
      <button onClick={keep}>Keep plain text</button>
      <button className="primary" onClick={migrate}>
        Make secret
      </button>
    </div>
  )
}
