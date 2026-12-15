import type { CaseInfo } from './caseTypes'

export function itemLabel(item: { name: string; caseInfo?: CaseInfo }) {
  return item.caseInfo ? item.name + ' · ' + item.caseInfo.label : item.name
}

/** Only show the safe inputs frozen by the runner. */
export function CaseDetails({ info }: { info?: CaseInfo }) {
  if (!info) return null
  return (
    <>
      {info.paths.length > 0 && <label>Expected {info.paths.join(' → ')}</label>}
      <label>
        {new Date(info.at).toLocaleString(undefined, { timeZone: info.timeZone })} · {info.timeZone}
      </label>
      {Object.entries(info.inputs).map(([name, value]) => (
        <label key={name}>
          {name} = <code>{value}</code>
        </label>
      ))}
    </>
  )
}
