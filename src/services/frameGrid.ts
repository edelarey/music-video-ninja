/** Frame grid for the music-video timeline.

Cuts are stored as exact frame times from the start of the audio: `round(t * fps) / fps`.
That keeps a long stitch from drifting by a frame at every join. The musical interval
`round((t - firstDownbeat) * fps)` is available for bar math; the picture is aligned to
the audio file, which starts at t = 0.
*/

export const DEFAULT_FPS = 24
export const DEFAULT_XFADE_FRAMES = 12

export type LoopMode = 'off' | 'repeat' | 'ping-pong'
export type SnapMode = 'off' | 'downbeat' | 'beat'
export type TransitionIn = 'cut' | 'xfade' | 'match'

export function normalizeFps(fps: number | null | undefined): number {
  if (typeof fps !== 'number' || !Number.isFinite(fps) || fps <= 0) return DEFAULT_FPS
  return fps
}

export function frameIndex(timeSeconds: number, fps: number): number {
  const rate = normalizeFps(fps)
  if (!Number.isFinite(timeSeconds)) return 0
  return Math.round(timeSeconds * rate)
}

export function timeAtFrame(frame: number, fps: number): number {
  return frame / normalizeFps(fps)
}

export function quantizeTime(timeSeconds: number, fps: number): number {
  const rate = normalizeFps(fps)
  return frameIndex(timeSeconds, rate) / rate
}

/** `B(t) = round((t - origin) * fps)`, origin usually the first downbeat. */
export function musicalFrame(timeSeconds: number, fps: number, origin = 0): number {
  const rate = normalizeFps(fps)
  if (!Number.isFinite(timeSeconds) || !Number.isFinite(origin)) return 0
  return Math.round((timeSeconds - origin) * rate)
}

export function framesBetween(start: number, end: number, fps: number, origin = 0): number {
  return musicalFrame(end, fps, origin) - musicalFrame(start, fps, origin)
}

export function segmentFrameCount(start: number, end: number, fps: number): number {
  return Math.max(0, frameIndex(end, fps) - frameIndex(start, fps))
}

export function nearestGridTime(time: number, grid: readonly number[], fps: number): number {
  const rate = normalizeFps(fps)
  if (!Number.isFinite(time)) return 0
  if (grid.length === 0) return quantizeTime(time, rate)

  let best = grid[0]!
  let bestDist = Math.abs(time - best)
  for (let i = 1; i < grid.length; i++) {
    const point = grid[i]!
    if (!Number.isFinite(point)) continue
    const dist = Math.abs(time - point)
    if (dist < bestDist || (dist === bestDist && point < best)) {
      best = point
      bestDist = dist
    }
  }
  return quantizeTime(best, rate)
}

export function snapRange(
  start: number,
  end: number,
  grid: readonly number[],
  fps: number,
  maxEnd?: number
): { start: number; end: number } {
  const rate = normalizeFps(fps)
  const cap = maxEnd != null && Number.isFinite(maxEnd) ? quantizeTime(Math.max(0, maxEnd), rate) : null
  let lo = nearestGridTime(Math.min(start, end), grid, rate)
  let hi = nearestGridTime(Math.max(start, end), grid, rate)
  lo = Math.max(0, lo)
  hi = Math.max(0, hi)
  if (cap != null) {
    lo = Math.min(lo, cap)
    hi = Math.min(hi, cap)
  }
  if (frameIndex(hi, rate) <= frameIndex(lo, rate)) {
    const next = grid.find((point) => frameIndex(point, rate) > frameIndex(lo, rate))
    hi = next != null ? quantizeTime(next, rate) : timeAtFrame(frameIndex(lo, rate) + 1, rate)
    if (cap != null && frameIndex(hi, rate) > frameIndex(cap, rate)) {
      hi = cap
      lo = timeAtFrame(Math.max(0, frameIndex(hi, rate) - 1), rate)
    }
  }
  return { start: lo, end: hi }
}

/** After clips have been packed across the song, land shared cuts on the grid without opening gaps. */
export function snapSharedBoundaries(
  ranges: readonly { start: number; end: number }[],
  duration: number,
  fps: number,
  grid: readonly number[]
): { start: number; end: number }[] {
  const rate = normalizeFps(fps)
  const total = Math.max(1, frameIndex(duration, rate))
  if (ranges.length === 0) return []

  const frames = ranges.map((range) => ({
    start: frameIndex(range.start, rate),
    end: Math.max(frameIndex(range.start, rate) + 1, frameIndex(range.end, rate)),
  }))
  frames[0]!.start = 0
  for (let i = 0; i < frames.length - 1; i++) {
    const current = frames[i]!
    const next = frames[i + 1]!
    const boundary = current.end
    const snapped = grid.length > 0
      ? frameIndex(nearestGridTime(boundary / rate, grid, rate), rate)
      : boundary
    const minBound = current.start + 1
    const maxBound = Math.max(minBound, next.end - 1)
    const clamped = Math.min(Math.max(snapped, minBound), Math.min(maxBound, total - 1))
    current.end = clamped
    next.start = clamped
  }
  const last = frames[frames.length - 1]!
  if (last.start >= total) last.start = Math.max(0, total - 1)
  last.end = total
  return frames.map((span) => ({
    start: timeAtFrame(span.start, rate),
    end: timeAtFrame(span.end, rate),
  }))
}

export function trimmedAvailableFrames(
  sourceDuration: number,
  sourceIn: number,
  sourceOut: number | null | undefined,
  fps: number
): { inFrame: number; outFrame: number; availableFrames: number } {
  const rate = normalizeFps(fps)
  const duration = Number.isFinite(sourceDuration) && sourceDuration > 0 ? sourceDuration : 0
  const durationFrames = Math.max(0, frameIndex(duration, rate))
  const inFrame = Math.min(durationFrames, Math.max(0, frameIndex(Number.isFinite(sourceIn) ? sourceIn : 0, rate)))
  const requestedOut = sourceOut == null || !Number.isFinite(sourceOut)
    ? durationFrames
    : frameIndex(sourceOut, rate)
  const outFrame = Math.min(durationFrames, Math.max(inFrame, requestedOut))
  return { inFrame, outFrame, availableFrames: Math.max(0, outFrame - inFrame) }
}

export function trimmedSeconds(
  sourceDuration: number,
  sourceIn: number,
  sourceOut: number | null | undefined
): number {
  const duration = Number.isFinite(sourceDuration) && sourceDuration > 0 ? sourceDuration : 0
  const start = Math.min(duration, Math.max(0, Number.isFinite(sourceIn) ? sourceIn : 0))
  const end = sourceOut == null || !Number.isFinite(sourceOut)
    ? duration
    : Math.min(duration, Math.max(start, sourceOut))
  return Math.max(0, end - start)
}

export function holdShortfallSeconds(
  regionSeconds: number,
  availableSeconds: number,
  loopMode: LoopMode,
  fps: number
): number {
  if (loopMode !== 'off') return 0
  const regionFrames = segmentFrameCount(0, Math.max(0, regionSeconds), fps)
  const availableFrames = Math.max(0, frameIndex(Math.max(0, availableSeconds), fps))
  const shortfall = regionFrames - availableFrames
  if (shortfall <= 0) return 0
  return shortfall / normalizeFps(fps)
}

/** Time of the last frame inside the trimmed source, for PNG export. */
export function lastFrameTime(
  sourceDuration: number,
  sourceIn: number,
  sourceOut: number | null | undefined,
  fps: number
): number {
  const rate = normalizeFps(fps)
  const trim = trimmedAvailableFrames(sourceDuration, sourceIn, sourceOut, rate)
  if (trim.availableFrames <= 0) return 0
  const lastIndex = Math.max(trim.inFrame, trim.outFrame - 1)
  const time = timeAtFrame(lastIndex, rate)
  const max = Math.max(0, sourceDuration - 1 / rate)
  return Math.min(Math.max(0, time), max)
}

export interface TimedClip {
  start: number
  end: number
  sourceIn?: number
  sourceOut?: number | null
  sourceDuration?: number
  loopMode?: LoopMode
  transitionIn?: TransitionIn
}

export interface TimelinePiece {
  kind: 'clip' | 'gap'
  frames: number
  clipIndex?: number
  inFrame: number
  outFrame: number
  availableFrames: number
  loopMode: LoopMode
  transitionIn: TransitionIn
  /** Centered dissolve into this clip, in frames. 0 keeps a hard cut. Duration is preserved. */
  fadeInFrames: number
}

function gapPiece(frames: number): TimelinePiece {
  return {
    kind: 'gap',
    frames,
    inFrame: 0,
    outFrame: 0,
    availableFrames: 0,
    loopMode: 'off',
    transitionIn: 'cut',
    fadeInFrames: 0,
  }
}

/**
 * Place clips on an absolute frame timeline. Later starts win overlaps.
 * Gaps become black so the picture stays locked to the song.
 * `xfade` is a centered dissolve only between two real clips.
 */
export function buildTimelinePieces(
  clips: readonly TimedClip[],
  totalFrames: number,
  fps: number,
  xfadeFrames = DEFAULT_XFADE_FRAMES
): TimelinePiece[] {
  const rate = normalizeFps(fps)
  const total = Math.max(0, Math.round(totalFrames))
  const blend = Math.max(0, xfadeFrames - (xfadeFrames % 2))

  type Span = {
    clipIndex: number
    start: number
    end: number
    inFrame: number
    outFrame: number
    availableFrames: number
    loopMode: LoopMode
    transitionIn: TransitionIn
  }

  const spans: Span[] = []
  clips.forEach((clip, clipIndex) => {
    let start = frameIndex(clip.start, rate)
    let end = frameIndex(clip.end, rate)
    if (end < start) [start, end] = [end, start]
    start = Math.max(0, Math.min(start, total))
    end = Math.max(0, Math.min(end, total))
    if (end <= start) return
    const trim = trimmedAvailableFrames(
      clip.sourceDuration ?? 0,
      clip.sourceIn ?? 0,
      clip.sourceOut,
      rate
    )
    spans.push({
      clipIndex,
      start,
      end,
      inFrame: trim.inFrame,
      outFrame: trim.outFrame,
      availableFrames: trim.availableFrames,
      loopMode: clip.loopMode ?? 'off',
      transitionIn: clip.transitionIn === 'xfade' ? 'xfade' : 'cut',
    })
  })
  spans.sort((a, b) => a.start - b.start || a.end - b.end || a.clipIndex - b.clipIndex)

  for (let i = 0; i < spans.length - 1; i++) {
    const current = spans[i]!
    const next = spans[i + 1]!
    if (current.end > next.start) current.end = next.start
  }

  const pieces: TimelinePiece[] = []
  let cursor = 0
  for (const span of spans) {
    if (span.end <= span.start) continue
    if (span.start > cursor) {
      pieces.push(gapPiece(span.start - cursor))
      cursor = span.start
    }
    const frames = span.end - span.start
    const previous = pieces[pieces.length - 1]
    let fadeInFrames = 0
    if (
      span.transitionIn === 'xfade' &&
      previous?.kind === 'clip' &&
      blend >= 2 &&
      previous.frames > blend &&
      frames > blend
    ) {
      fadeInFrames = blend
    }
    pieces.push({
      kind: 'clip',
      frames,
      clipIndex: span.clipIndex,
      inFrame: span.inFrame,
      outFrame: span.outFrame,
      availableFrames: span.availableFrames,
      loopMode: span.loopMode,
      transitionIn: span.transitionIn,
      fadeInFrames,
    })
    cursor = span.end
  }
  if (cursor < total) pieces.push(gapPiece(total - cursor))
  return pieces
}

/** Frame counts for a centered crossfade that does not change the timeline length. */
/** True when this clip uses trim, a hold, or a crossfade. The default loop/hard-cut path stays off this. */
export function clipNeedsFrameAccurateRender(clip: {
  loopMode?: string | null
  sourceIn?: number | null
  sourceOut?: number | null
  sourceDuration?: number | null
  transitionIn?: string | null
}): boolean {
  if (clip.loopMode === 'off') return true
  if (clip.transitionIn === 'xfade') return true
  const sourceIn = clip.sourceIn ?? 0
  if (Number.isFinite(sourceIn) && sourceIn > 1e-3) return true
  if (clip.sourceOut == null || !Number.isFinite(clip.sourceOut)) return false
  if (clip.sourceDuration == null || !Number.isFinite(clip.sourceDuration)) return true
  return clip.sourceOut < clip.sourceDuration - 1e-3
}

export function centeredFadeSpans(
  framesA: number,
  framesB: number,
  fade: number
): { prefix: number; fade: number; suffix: number; half: number } | null {
  const blend = fade - (fade % 2)
  if (blend < 2 || framesA <= blend || framesB <= blend) return null
  const half = blend / 2
  return {
    prefix: framesA - half,
    fade: blend,
    suffix: framesB - half,
    half,
  }
}
