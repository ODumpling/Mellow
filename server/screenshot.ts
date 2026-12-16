import { deflateSync, inflateSync } from 'node:zlib'

// Zero-dependency PNG decoder, encoder and pixel-diff comparison for Check screenshot steps.
// Supports standard non-interlaced 8-bit PNGs produced by Playwright (grayscale, RGB, palette,
// grayscale+alpha, RGBA).

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

const crcTable = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf: Uint8Array, start = 0, end = buf.length): number {
  let c = 0xffffffff
  for (let i = start; i < end; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

/** Fast dimension read from a PNG's IHDR chunk. */
export function pngDimensions(buf: Buffer): { width: number; height: number } {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIG))
    throw Error('Screenshot is not a valid PNG image')
  const type = buf.toString('ascii', 12, 16)
  if (type !== 'IHDR') throw Error('PNG is missing its IHDR header')
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

/** Decode a standard 8-bit non-interlaced PNG into RGBA pixels. */
export function decodePng(buf: Buffer): { width: number; height: number; data: Uint8Array } {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIG))
    throw Error('Screenshot is not a valid PNG image')
  let offset = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  let palette: Uint8Array | undefined
  let trns: Uint8Array | undefined
  const idat: Buffer[] = []

  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset)
    const type = buf.toString('ascii', offset + 4, offset + 8)
    const start = offset + 8
    const end = start + len
    if (end + 4 > buf.length) break
    if (type === 'IHDR') {
      width = buf.readUInt32BE(start)
      height = buf.readUInt32BE(start + 4)
      bitDepth = buf[start + 8]
      colorType = buf[start + 9]
      interlace = buf[start + 12]
    } else if (type === 'PLTE') {
      palette = buf.subarray(start, end)
    } else if (type === 'tRNS') {
      trns = buf.subarray(start, end)
    } else if (type === 'IDAT') {
      idat.push(buf.subarray(start, end))
    } else if (type === 'IEND') {
      break
    }
    offset = end + 4
  }

  if (!width || !height) throw Error('PNG image has invalid dimensions')
  if (bitDepth !== 8 || interlace !== 0)
    throw Error('Only 8-bit non-interlaced PNG images are supported')

  const bpp =
    colorType === 6
      ? 4
      : colorType === 2
        ? 3
        : colorType === 4
          ? 2
          : colorType === 0 || colorType === 3
            ? 1
            : 0
  if (!bpp) throw Error('Unsupported PNG color type: ' + colorType)

  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * bpp
  const recon = new Uint8Array(height * stride)

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const srcRow = y * (stride + 1) + 1
    const dstRow = y * stride
    const prevRow = (y - 1) * stride
    for (let x = 0; x < stride; x++) {
      const v = raw[srcRow + x]
      const a = x >= bpp ? recon[dstRow + x - bpp] : 0
      const b = y > 0 ? recon[prevRow + x] : 0
      const c = x >= bpp && y > 0 ? recon[prevRow + x - bpp] : 0
      let out = v
      if (filter === 1) out = (v + a) & 0xff
      else if (filter === 2) out = (v + b) & 0xff
      else if (filter === 3) out = (v + ((a + b) >>> 1)) & 0xff
      else if (filter === 4) out = (v + paeth(a, b, c)) & 0xff
      recon[dstRow + x] = out
    }
  }

  const rgba = new Uint8Array(width * height * 4)
  if (colorType === 6) {
    rgba.set(recon)
  } else if (colorType === 2) {
    for (let i = 0, j = 0; i < recon.length; i += 3, j += 4) {
      rgba[j] = recon[i]
      rgba[j + 1] = recon[i + 1]
      rgba[j + 2] = recon[i + 2]
      rgba[j + 3] = 255
    }
  } else if (colorType === 4) {
    for (let i = 0, j = 0; i < recon.length; i += 2, j += 4) {
      rgba[j] = rgba[j + 1] = rgba[j + 2] = recon[i]
      rgba[j + 3] = recon[i + 1]
    }
  } else if (colorType === 0) {
    for (let i = 0, j = 0; i < recon.length; i++, j += 4) {
      rgba[j] = rgba[j + 1] = rgba[j + 2] = recon[i]
      rgba[j + 3] = 255
    }
  } else if (colorType === 3) {
    if (!palette) throw Error('Indexed PNG is missing its palette')
    for (let i = 0, j = 0; i < recon.length; i++, j += 4) {
      const idx = recon[i]
      rgba[j] = palette[idx * 3] ?? 0
      rgba[j + 1] = palette[idx * 3 + 1] ?? 0
      rgba[j + 2] = palette[idx * 3 + 2] ?? 0
      rgba[j + 3] = trns && idx < trns.length ? trns[idx] : 255
    }
  }
  return { width, height, data: rgba }
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 4, 'ascii')
  out.set(data, 8)
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length)
  return out
}

/** Encode RGBA pixels as an 8-bit PNG buffer. */
export function encodePng(width: number, height: number, rgba: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const stride = width * 4
  const raw = Buffer.allocUnsafe(height * (stride + 1))
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1)
  }
  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

export type ScreenshotComparison = {
  passed: boolean
  diffPercent: number
  diffPixels: number
  totalPixels: number
  baselineSize: { width: number; height: number }
  actualSize: { width: number; height: number }
  diffPng: Buffer
}

/**
 * Pixel-by-pixel comparison of two PNG screenshots. Minor per-channel antialiasing jitter (<= 4)
 * is tolerated; differing pixels are painted bright rose on a dimmed grayscale ghost of the
 * actual screenshot so changes stand out in context.
 */
export function compareScreenshots(
  baselinePng: Buffer,
  actualPng: Buffer,
  maxDiffPercent = 0.5,
  channelTolerance = 4,
): ScreenshotComparison {
  const a = decodePng(baselinePng)
  const b = decodePng(actualPng)
  const width = Math.max(a.width, b.width)
  const height = Math.max(a.height, b.height)
  const diff = new Uint8Array(width * height * 4)
  let diffPixels = 0

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const out = (y * width + x) * 4
      const inA = x < a.width && y < a.height
      const inB = x < b.width && y < b.height
      if (!inA || !inB) {
        diffPixels++
        diff[out] = 225
        diff[out + 1] = 29
        diff[out + 2] = 72
        diff[out + 3] = 255
        continue
      }
      const ia = (y * a.width + x) * 4
      const ib = (y * b.width + x) * 4
      const dr = Math.abs(a.data[ia] - b.data[ib])
      const dg = Math.abs(a.data[ia + 1] - b.data[ib + 1])
      const db = Math.abs(a.data[ia + 2] - b.data[ib + 2])
      const da = Math.abs(a.data[ia + 3] - b.data[ib + 3])
      if (Math.max(dr, dg, db, da) > channelTolerance) {
        diffPixels++
        diff[out] = 225
        diff[out + 1] = 29
        diff[out + 2] = 72
        diff[out + 3] = 255
      } else {
        // Dimmed grayscale ghost of the actual pixel so diffs stay visually anchored.
        const lum = Math.round(b.data[ib] * 0.299 + b.data[ib + 1] * 0.587 + b.data[ib + 2] * 0.114)
        const muted = Math.round(lum * 0.45 + 140)
        diff[out] = muted
        diff[out + 1] = muted
        diff[out + 2] = muted
        diff[out + 3] = 255
      }
    }
  }

  const totalPixels = width * height
  const diffPercent = Math.round((diffPixels / totalPixels) * 10000) / 100
  return {
    passed: diffPercent <= maxDiffPercent,
    diffPercent,
    diffPixels,
    totalPixels,
    baselineSize: { width: a.width, height: a.height },
    actualSize: { width: b.width, height: b.height },
    diffPng: encodePng(width, height, diff),
  }
}
