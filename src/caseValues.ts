import type { Cell, Column } from './caseTypes.ts'

export function formatsFor(column: Column): string[] {
  switch (column.type) {
    case 'boolean':
      return ['true/false', 'True/False', 'Yes/No', '1/0']
    case 'date':
      return ['YYYY-MM-DD', 'DD/MM/YYYY', 'MM/DD/YYYY']
    case 'datetime':
      return ['ISO', 'datetime-local', 'YYYY-MM-DD HH:mm', 'DD/MM/YYYY HH:mm', 'MM/DD/YYYY HH:mm']
    default:
      return []
  }
}

const day = 86400000
const minute = 60000
const isoDay = (ms: number) => {
  const date = new Date(ms)
  if (!(date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999))
    throw Error('Date or offset outside calendar range')
  return date.toISOString().slice(0, 10)
}

function calendar(value: string) {
  const relative = /^(yesterday|tomorrow|today(?:\s*([+-])\s*(\d+)\s*days?)?)$/i.exec(value)
  if (relative) {
    const base = relative[1].toLowerCase()
    const days =
      base === 'yesterday'
        ? -1
        : base === 'tomorrow'
          ? 1
          : Number((relative[2] ?? '') + (relative[3] ?? '0'))
    if (Math.abs(days) > 3652058) throw Error('Invalid date offset')
    return { relative: true, days }
  }
  const ms = Date.parse(value + 'T00:00:00Z')
  if (!/^\d{4}-\d\d-\d\d$/.test(value) || !Number.isFinite(ms) || isoDay(ms) !== value)
    throw Error('Expected YYYY-MM-DD, Yesterday, Tomorrow or Today +/- N days')
  return { relative: false, days: ms / day }
}

function zonedClock(timeZone: string) {
  if (!timeZone) throw Error('Missing time zone')
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  return (ms: number) => {
    const parts = Object.fromEntries(formatter.formatToParts(ms).map((p) => [p.type, p.value]))
    return Date.parse(
      parts.year.padStart(4, '0') +
        '-' +
        parts.month +
        '-' +
        parts.day +
        'T' +
        parts.hour +
        ':' +
        parts.minute +
        ':' +
        parts.second +
        'Z',
    )
  }
}

function displayDate(date: string, format: string) {
  const [year, month, d] = date.split('-')
  if (format.startsWith('DD/')) return [d, month, year].join('/')
  if (format.startsWith('MM/')) return [month, d, year].join('/')
  return date
}

function parseDateTime(value: string) {
  const match =
    /^(\d{4}-\d\d-\d\d)[T ]([01]\d|2[0-3]):([0-5]\d)(:[0-5]\d)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/.exec(
      value,
    )
  if (!match) throw Error('Expected date and time YYYY-MM-DD HH:mm with optional UTC offset')
  const [, date, hour, min, seconds = '', offset] = match
  const wall =
    calendar(date).days * day + (+hour * 60 + +min) * minute + Number(seconds.slice(1)) * 1000
  const time = hour + ':' + min + seconds
  const stamp = date + 'T' + time
  return { wall, stamp, date, hour, min, offset }
}

function dateTime(value: string, timeZone: string, format: string) {
  const { wall, stamp, date, hour, min, offset } = parseDateTime(value)
  const local = zonedClock(timeZone)
  // Sample both sides of a possible transition. Only offsets that round-trip
  // to the requested wall time are candidates, including half-hour changes.
  const offsets = new Set([wall - day, wall, wall + day].map((ms) => local(ms) - ms))
  const possible = [...offsets].filter((delta) => local(wall - delta) === wall)
  if (!possible.length) throw Error('Nonexistent local time in ' + timeZone)
  if (offset && local(Date.parse(stamp + offset)) !== wall)
    throw Error('UTC offset does not match ' + timeZone)
  if (!offset && possible.length > 1)
    throw Error('Ambiguous local time in ' + timeZone + ' requires an explicit UTC offset')
  if (format === 'datetime-local') return stamp
  if (format !== 'ISO') return displayDate(date, format) + ' ' + hour + ':' + min
  const delta = possible[0] / minute
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    stamp +
    (offset ??
      (delta < 0 ? '-' : '+') +
        pad(Math.floor(Math.abs(delta) / 60)) +
        ':' +
        pad(Math.abs(delta) % 60))
  )
}

function checkBounds(
  value: bigint,
  min: bigint | undefined,
  max: bigint | undefined,
  column: Column,
) {
  if (min !== undefined && (value < min || (column.exclusiveMin && value === min)))
    throw Error('Value violates minimum ' + column.min)
  if (max !== undefined && (value > max || (column.exclusiveMax && value === max)))
    throw Error('Value violates maximum ' + column.max)
}

function checkRange(min: bigint | undefined, max: bigint | undefined, column: Column, step = 1n) {
  if (
    min !== undefined &&
    max !== undefined &&
    min + (column.exclusiveMin ? step : 0n) > max - (column.exclusiveMax ? 1n : 0n)
  )
    throw Error('Minimum and maximum leave no permitted values')
}

const places = (value?: string) => value?.split('.')[1]?.length ?? 0

// Keep all operands in a common fixed-point unit, including the step.
function limits(column: Column, input?: string) {
  const decimal = column.type === 'decimal'
  const precision = column.precision
  if (
    precision !== undefined &&
    (!decimal || !Number.isSafeInteger(precision) || precision < 0 || precision > 100)
  )
    throw Error('Decimal precision must be an integer from 0 to 100')
  const scale = decimal
    ? (precision ??
      Math.max(places(column.min), places(column.max), places(column.step), places(input), 2))
    : 0
  function parse(value: string) {
    if (!(decimal ? /^[+-]?\d+(?:\.\d+)?$/ : /^[+-]?\d+$/).test(value))
      throw Error(decimal ? 'Expected a decimal number' : 'Expected an integer')
    if (places(value) > scale) throw Error('Value exceeds decimal precision ' + scale)
    return BigInt(value.replace('.', '') + '0'.repeat(scale - places(value)))
  }
  function print(value: bigint) {
    if (!scale) return String(value)
    const digits = String(value < 0n ? -value : value).padStart(scale + 1, '0')
    return (value < 0n ? '-' : '') + digits.slice(0, -scale) + '.' + digits.slice(-scale)
  }
  const min = column.min === undefined ? undefined : parse(column.min)
  const max = column.max === undefined ? undefined : parse(column.max)
  const step = column.step === undefined ? 1n : parse(column.step)
  if (step <= 0n) throw Error('Step must be positive')
  if (column.type === 'text' && ((min ?? 0n) < 0n || (max ?? 0n) < 0n))
    throw Error('Text lengths cannot be negative')
  checkRange(min, max, column, step)
  return { min, max, step, parse, print }
}

export function validateColumn(column: Column): void {
  if (!column.id?.trim() || !column.name?.trim()) throw Error('Column needs an ID and name')
  if (column.step !== undefined && !['integer', 'decimal'].includes(column.type))
    throw Error('Step requires a numeric column')
  if (column.precision !== undefined && column.type !== 'decimal')
    throw Error('Precision requires a decimal column')
  if (column.pattern !== undefined && column.type !== 'text')
    throw Error('Pattern requires a text column')
  if (
    (column.min !== undefined || column.max !== undefined) &&
    !['text', 'integer', 'decimal', 'date', 'datetime'].includes(column.type)
  )
    throw Error('Bounds are unsupported for this column type')
  switch (column.type) {
    case 'text':
      if (column.pattern !== undefined) new RegExp(column.pattern, 'u')
      limits(column)
      break
    case 'integer':
    case 'decimal':
      limits(column)
      break
    case 'date': {
      const min = column.min === undefined ? undefined : calendar(column.min)
      const max = column.max === undefined ? undefined : calendar(column.max)
      if (min && max && min.relative === max.relative)
        checkRange(BigInt(min.days), BigInt(max.days), column)
      break
    }
    case 'enum': {
      if (!column.options?.length) throw Error('Enum requires options')
      const ids = new Set<string>(),
        labels = new Set<string>()
      for (const { id, label } of column.options) {
        const key = label.trim().toLowerCase()
        if (!id.trim() || !key || ids.has(id) || labels.has(key))
          throw Error('Enum option IDs and labels must be nonempty and unique')
        ids.add(id)
        labels.add(key)
      }
      break
    }
    case 'datetime': {
      const min = column.min === undefined ? undefined : parseDateTime(column.min)
      const max = column.max === undefined ? undefined : parseDateTime(column.max)
      if (min && max && min.offset === max.offset)
        checkRange(BigInt(min.wall / 1000), BigInt(max.wall / 1000), column)
      break
    }
    case 'boolean':
    case 'reference':
      break
    default:
      throw Error('Unknown column type')
  }
}

export function cellValue(
  column: Column,
  cell: Cell,
  at: number,
  timeZone: string,
  format?: string,
): string | null {
  validateColumn(column)
  const formats = formatsFor(column)
  if (format && !formats.includes(format)) throw Error('Unsupported format for ' + column.type)
  const selected = format || formats[0]
  if (cell.mode === 'null') return null
  if (cell.mode === 'empty') return ''
  const { value } = cell
  if (cell.mode === 'raw') {
    if (column.type === 'reference') throw Error('Environment references require a variable name')
    return value
  }
  switch (column.type) {
    case 'text': {
      const { min, max } = limits(column)
      checkBounds(BigInt([...value].length), min, max, column)
      if (column.pattern && !new RegExp(column.pattern, 'u').test(value))
        throw Error('Text does not match pattern')
      return value
    }
    case 'integer':
    case 'decimal': {
      const { min, max, step, parse, print } = limits(column, value)
      const number = parse(value)
      checkBounds(number, min, max, column)
      if ((number - (min ?? 0n)) % step !== 0n)
        throw Error('Value does not match step ' + column.step)
      return column.precision === undefined ? value : print(number)
    }
    case 'date': {
      const today = Math.floor(zonedClock(timeZone)(at) / day)
      function resolve(expr: string) {
        const { days, relative } = calendar(expr)
        const result = days + (relative ? today : 0)
        isoDay(result * day)
        return BigInt(result)
      }
      const days = resolve(value)
      const min = column.min === undefined ? undefined : resolve(column.min)
      const max = column.max === undefined ? undefined : resolve(column.max)
      checkRange(min, max, column)
      checkBounds(days, min, max, column)
      return displayDate(isoDay(Number(days) * day), selected)
    }
    case 'datetime': {
      const instant = (stamp: string) => BigInt(Date.parse(dateTime(stamp, timeZone, 'ISO')) / 1000)
      const min = column.min === undefined ? undefined : instant(column.min)
      const max = column.max === undefined ? undefined : instant(column.max)
      checkRange(min, max, column)
      if (min !== undefined || max !== undefined) checkBounds(instant(value), min, max, column)
      return dateTime(value, timeZone, selected)
    }
    case 'boolean':
      if (!/^(true|false)$/i.test(value)) throw Error('Expected true or false')
      return selected.split('/')[value.toLowerCase() === 'true' ? 0 : 1]
    case 'enum': {
      const option = column.options!.find((o) => o.id === value)
      if (!option) throw Error('Unknown enum option ID')
      return option.label
    }
    case 'reference': {
      const name = /^\{\{\s*([A-Za-z_]\w{0,63})\s*\}\}$/.exec(value)?.[1] ?? value
      if (!/^[A-Za-z_]\w{0,63}$/.test(name)) throw Error('Invalid environment variable name')
      return '{{' + name + '}}'
    }
  }
}

function boundaries(min: bigint | undefined, max: bigint | undefined, step: bigint) {
  const points = new Map<bigint, string>()
  if (min !== undefined) {
    points.set(min - step, 'Below minimum')
    points.set(min, 'Minimum')
    points.set(min + step, 'Above minimum')
  }
  if (max !== undefined) {
    points.set(max - step, 'Below maximum')
    points.set(max, 'Maximum')
    points.set(max + step, 'Above maximum')
    if (min !== undefined) {
      const middle = min + ((max - min) / (2n * step)) * step
      if (!points.has(middle)) points.set(middle, 'Midpoint')
    }
  }
  return [...points].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}

export function generateCases(column: Column): { cell: Cell; reason: string }[] {
  validateColumn(column)
  const cases: { cell: Cell; reason: string }[] = []
  function add(value: string, reason: string, mode?: Cell['mode']) {
    cases.push({ cell: mode ? { value, mode } : { value }, reason })
  }
  function suggest(
    value: string,
    reason: string,
    validate: () => void = () => cellValue(column, { value }, 0, 'UTC'),
  ) {
    try {
      validate()
      add(value, reason)
    } catch (error) {
      add(value, reason + ' (' + (error as Error).message + ')', 'raw')
    }
  }
  switch (column.type) {
    case 'boolean':
      add('true', 'True')
      add('false', 'False')
      return cases
    case 'enum':
      for (const option of column.options!) add(option.id, option.label)
      return cases
    case 'integer':
    case 'decimal':
    case 'text': {
      const { min, max, step, print } = limits(column)
      for (const [point, reason] of boundaries(min, max, step)) {
        if (column.type === 'text') {
          if (point <= 0n) continue
          if (point > 4000n) throw Error('Cannot generate text longer than 4,000 characters')
          suggest('a'.repeat(Number(point)), reason + ' (' + point + ' characters)')
        } else suggest(print(point), reason)
      }
      if (column.type !== 'text') add('abc', 'Invalid number format', 'raw')
      break
    }
    case 'date': {
      const min = column.min === undefined ? undefined : calendar(column.min)
      const max = column.max === undefined ? undefined : calendar(column.max)
      // A fixed and a relative boundary cannot be compared until run start.
      for (const relative of new Set([min?.relative, max?.relative])) {
        if (relative === undefined) continue
        const lower = min?.relative === relative ? BigInt(min.days) : undefined
        const upper = max?.relative === relative ? BigInt(max.days) : undefined
        for (const [point, reason] of boundaries(lower, upper, 1n)) {
          if (!relative && (point < -719162n || point > 2932896n)) continue
          const value = relative
            ? point === 0n
              ? 'Today'
              : 'Today ' + (point < 0n ? '- ' : '+ ') + Math.abs(Number(point)) + ' days'
            : isoDay(Number(point) * day)
          suggest(value, reason, () => checkBounds(point, lower, upper, column))
        }
      }
      add('invalid date', 'Invalid date format', 'raw')
      break
    }
    case 'datetime':
      add('invalid time', 'Invalid date and time format', 'raw')
      break
    case 'reference':
      return cases
  }
  add('', 'Empty field', 'empty')
  return cases
}
