/** In-browser beat grid for when no shot plan was imported.

Energy-onset autocorrelation on a downsampled mono mix. Accurate on a clear
pulse; a shot plan from a proper audio analysis is still the grid to trust.
*/

export interface DetectedGrid {
  tempoBpm: number
  timeSignature: [number, number]
  firstDownbeat: number
  beats: number[]
  downbeats: number[]
}

const TARGET_RATE = 8000
const HOP = 80

export function detectBeatGrid(
  samples: Float32Array,
  sampleRate: number,
  options?: {
    timeSignature?: [number, number]
    minBpm?: number
    maxBpm?: number
  }
): DetectedGrid {
  const beatsPerBar = normalizeBeatsPerBar(options?.timeSignature?.[0])
  const denominator = normalizeDenominator(options?.timeSignature?.[1])
  const empty: DetectedGrid = {
    tempoBpm: 0,
    timeSignature: [beatsPerBar, denominator],
    firstDownbeat: 0,
    beats: [],
    downbeats: [],
  }
  if (samples.length < 2 || !(sampleRate > 0)) return empty

  const duration = samples.length / sampleRate
  const mono = resampleLinear(samples, sampleRate, TARGET_RATE)
  const onset = onsetEnvelope(mono, HOP)
  if (onset.length < 8 || peak(onset) < 1e-4) return empty

  const hopSec = HOP / TARGET_RATE
  const minBpm = options?.minBpm ?? 70
  const maxBpm = options?.maxBpm ?? 180
  const minLag = Math.max(1, Math.round(60 / maxBpm / hopSec))
  const maxLag = Math.min(onset.length - 2, Math.round(60 / minBpm / hopSec))
  if (maxLag <= minLag) return empty

  const period = bestPeriod(onset, minLag, maxLag)
  if (period < 1) return empty

  const offset = bestOffset(onset, period)
  const beats: number[] = []
  for (let frame = offset; frame < onset.length; frame += period) {
    const time = frame * hopSec
    if (time >= duration - hopSec) break
    beats.push(roundTime(time))
  }
  if (beats.length < 2) return empty

  const phase = bestDownbeatPhase(beats, onset, hopSec, beatsPerBar)
  const downbeats = beats.filter((_, index) => (index - phase) % beatsPerBar === 0)
  const tempoBpm = roundTime(60 / (period * hopSec))

  return {
    tempoBpm,
    timeSignature: [beatsPerBar, denominator],
    firstDownbeat: downbeats[0] ?? beats[0] ?? 0,
    beats,
    downbeats,
  }
}

export function deriveDownbeats(
  beats: readonly number[],
  beatsPerBar: number,
  firstDownbeat?: number | null
): number[] {
  if (beats.length === 0) return []
  const per = normalizeBeatsPerBar(beatsPerBar)
  let start = 0
  if (firstDownbeat != null && Number.isFinite(firstDownbeat)) {
    let bestDist = Infinity
    beats.forEach((beat, index) => {
      const dist = Math.abs(beat - firstDownbeat)
      if (dist < bestDist) {
        bestDist = dist
        start = index
      }
    })
  }
  const downbeats: number[] = []
  for (let index = start; index < beats.length; index += per) downbeats.push(beats[index]!)
  for (let index = start - per; index >= 0; index -= per) downbeats.unshift(beats[index]!)
  return downbeats
}

function normalizeBeatsPerBar(value: number | undefined): number {
  if (value == null || !Number.isFinite(value) || value < 1) return 4
  return Math.min(12, Math.round(value))
}

function normalizeDenominator(value: number | undefined): number {
  if (value == null || !Number.isFinite(value) || value < 1) return 4
  return Math.round(value)
}

function roundTime(value: number): number {
  return Math.round(value * 10000) / 10000
}

function peak(values: Float32Array): number {
  let max = 0
  for (let i = 0; i < values.length; i++) max = Math.max(max, values[i] ?? 0)
  return max
}

function resampleLinear(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return input
  const outLength = Math.max(1, Math.round((input.length * toRate) / fromRate))
  const out = new Float32Array(outLength)
  const scale = fromRate / toRate
  const last = input.length - 1
  for (let i = 0; i < outLength; i++) {
    const pos = i * scale
    const i0 = Math.min(last, Math.floor(pos))
    const i1 = Math.min(last, i0 + 1)
    const fraction = pos - i0
    out[i] = (input[i0] ?? 0) * (1 - fraction) + (input[i1] ?? 0) * fraction
  }
  return out
}

function onsetEnvelope(samples: Float32Array, hop: number): Float32Array {
  const frames = Math.floor(samples.length / hop)
  const onset = new Float32Array(frames)
  let previous = 0
  for (let frame = 0; frame < frames; frame++) {
    let sum = 0
    const base = frame * hop
    for (let k = 0; k < hop; k++) {
      const sample = samples[base + k] ?? 0
      sum += sample * sample
    }
    const rms = Math.sqrt(sum / hop)
    onset[frame] = Math.max(0, rms - previous)
    previous = rms
  }
  return onset
}

function bestPeriod(onset: Float32Array, minLag: number, maxLag: number): number {
  let bestLag = minLag
  let bestScore = -Infinity
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0
    const limit = onset.length - lag
    for (let i = 0; i < limit; i++) sum += (onset[i] ?? 0) * (onset[i + lag] ?? 0)
    const score = sum / limit
    if (score > bestScore) {
      bestScore = score
      bestLag = lag
    }
  }
  return bestLag
}

function bestOffset(onset: Float32Array, period: number): number {
  let best = 0
  let bestScore = -Infinity
  for (let offset = 0; offset < period; offset++) {
    let sum = 0
    let count = 0
    for (let frame = offset; frame < onset.length; frame += period) {
      sum += windowPeak(onset, frame)
      count += 1
    }
    const score = count > 0 ? sum / count : 0
    if (score > bestScore) {
      bestScore = score
      best = offset
    }
  }
  return best
}

function bestDownbeatPhase(
  beats: readonly number[],
  onset: Float32Array,
  hopSec: number,
  beatsPerBar: number
): number {
  let bestPhase = 0
  let bestScore = -Infinity
  for (let phase = 0; phase < beatsPerBar; phase++) {
    let sum = 0
    let count = 0
    for (let index = phase; index < beats.length; index += beatsPerBar) {
      const frame = Math.round((beats[index] ?? 0) / hopSec)
      sum += windowPeak(onset, frame)
      count += 1
    }
    const score = count > 0 ? sum / count : 0
    if (score > bestScore) {
      bestScore = score
      bestPhase = phase
    }
  }
  return bestPhase
}

function windowPeak(onset: Float32Array, frame: number): number {
  let max = 0
  const from = Math.max(0, frame - 1)
  const to = Math.min(onset.length - 1, frame + 1)
  for (let i = from; i <= to; i++) max = Math.max(max, onset[i] ?? 0)
  return max
}
