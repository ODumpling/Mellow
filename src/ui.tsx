import { LoaderCircle } from 'lucide-react'
import { active, type Summary } from './model'

export const date = (n: number) =>
  new Date(n).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
export function Status({ run }: { run?: Summary }) {
  return (
    <span className={'status ' + run?.status}>
      {run && active(run) ? <LoaderCircle className="spin" /> : <i />}
      {run?.status || 'Not run'}
    </span>
  )
}
