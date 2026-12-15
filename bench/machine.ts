// The machine a benchmark ran on, recorded with its results. On macOS this includes the model,
// so results name the reference laptop (PLAN.md §4) exactly; on Windows, the maker and model.
import { execFileSync } from 'node:child_process'
import { cpus, loadavg, platform, release, totalmem } from 'node:os'

function windowsHardware(): Record<string, string> {
  try {
    const model = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "$c = Get-CimInstance Win32_ComputerSystem; $c.Manufacturer + ' ' + $c.Model",
      ],
      { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    ).trim()
    return model ? { 'Model Name': model } : {}
  } catch {
    return {}
  }
}

function hardware(): Record<string, string> {
  if (platform() === 'win32') return windowsHardware()
  if (platform() !== 'darwin') return {}
  try {
    const out = execFileSync('system_profiler', ['SPHardwareDataType'], {
      encoding: 'utf8',
      timeout: 15_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return Object.fromEntries(
      out
        .split('\n')
        .map((l) => l.trim().match(/^([^:]+):\s+(.+)$/))
        .filter((m) => !!m)
        .map((m) => [m[1], m[2]]),
    )
  } catch {
    return {}
  }
}

export function machine(browser = '') {
  const hw = hardware()
  return {
    model: hw['Model Name']
      ? hw['Model Name'] + (hw['Model Identifier'] ? ' (' + hw['Model Identifier'] + ')' : '')
      : 'unknown',
    cpu: hw['Chip'] ?? cpus()[0]?.model ?? 'unknown',
    cores: cpus().length,
    memoryGB: Math.round(totalmem() / 1024 ** 3),
    os: platform() + ' ' + release(),
    node: process.version,
    chromium: browser,
    /** 1, 5 and 15 minute load averages when the benchmark started. */
    load: loadavg().map((n) => Math.round(n * 10) / 10),
  }
}
export type Machine = ReturnType<typeof machine>

export const describeMachine = (m: Machine) =>
  `${m.model}, ${m.cpu}, ${m.cores} cores, ${m.memoryGB} GB, ${m.os}, Node ${m.node}` +
  (m.chromium ? ', Chromium ' + m.chromium : '')

/** Quantile by linear interpolation between closest ranks. */
export function quantile(xs: number[], q: number) {
  const s = [...xs].sort((a, b) => a - b)
  if (!s.length) return NaN
  const at = (s.length - 1) * q,
    lo = Math.floor(at)
  return s[lo] + (s[Math.ceil(at)] - s[lo]) * (at - lo)
}
export const median = (xs: number[]) => quantile(xs, 0.5)
export const p95 = (xs: number[]) => quantile(xs, 0.95)

/** A Markdown table from a header row and body rows. */
export const markdown = (t: string[][]) =>
  [t[0], t[0].map(() => '---'), ...t.slice(1)].map((r) => '| ' + r.join(' | ') + ' |').join('\n')
