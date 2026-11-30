import { describe, expect, it } from 'vitest'
import {
  buildTimelinePieces,
  centeredFadeSpans,
  clipNeedsFrameAccurateRender,
  frameIndex,
  framesBetween,
  holdShortfallSeconds,
  lastFrameTime,
  nearestGridTime,
  quantizeTime,
  snapRange,
  snapSharedBoundaries,
  timeAtFrame,
} from './frameGrid'

describe('frame grid', () => {
  it('quantizes clock time onto the project fps from timeline zero', () => {
    expect(frameIndex(0.42, 24)).toBe(10)
    expect(timeAtFrame(10, 24)).toBeCloseTo(10 / 24, 10)
    expect(quantizeTime(0.42, 24)).toBeCloseTo(10 / 24, 10)
    expect(quantizeTime(8, 24)).toBe(8)
  })

  it('counts musical frames from the first downbeat', () => {
    expect(framesBetween(0.42, 2.37, 24, 0.42)).toBe(47)
    expect(frameIndex(2.37, 24) - frameIndex(0.42, 24)).toBe(47)
  })

  it('snaps an edge to the nearest downbeat, then to a frame', () => {
    const grid = [0.42, 2.37, 4.32]
    expect(nearestGridTime(1.2, grid, 24)).toBeCloseTo(quantizeTime(0.42, 24), 10)
    expect(nearestGridTime(2.0, grid, 24)).toBeCloseTo(quantizeTime(2.37, 24), 10)
    const range = snapRange(1.2, 3.9, grid, 24)
    expect(range.start).toBeCloseTo(quantizeTime(0.42, 24), 10)
    expect(range.end).toBeCloseTo(quantizeTime(4.32, 24), 10)
    expect(range.end).toBeGreaterThan(range.start)
  })

  it('keeps a packed timeline gapless and on the grid', () => {
    const aligned = snapSharedBoundaries(
      [
        { start: 0, end: 7.9 },
        { start: 7.9, end: 16 },
      ],
      16,
      24,
      [0, 8, 16]
    )
    expect(aligned[0]?.start).toBe(0)
    expect(aligned[0]?.end).toBe(8)
    expect(aligned[1]?.start).toBe(8)
    expect(aligned[1]?.end).toBe(16)
    const frames = aligned.reduce(
      (sum, span) => sum + frameIndex(span.end, 24) - frameIndex(span.start, 24),
      0
    )
    expect(frames).toBe(frameIndex(16, 24))
  })

  it('places shots on absolute frames, fills gaps, and marks section crossfades', () => {
    const pieces = buildTimelinePieces(
      [
        {
          start: 2,
          end: 8,
          sourceDuration: 10,
          sourceIn: 1,
          sourceOut: 5,
          loopMode: 'off',
          transitionIn: 'cut',
        },
        {
          start: 8,
          end: 16,
          sourceDuration: 6,
          loopMode: 'off',
          transitionIn: 'xfade',
        },
        {
          start: 14,
          end: 18,
          sourceDuration: 4,
          loopMode: 'repeat',
          transitionIn: 'match',
        },
      ],
      frameIndex(20, 24),
      24
    )
    expect(pieces[0]).toMatchObject({ kind: 'gap', frames: frameIndex(2, 24) })
    const first = pieces[1]
    expect(first).toMatchObject({
      kind: 'clip',
      clipIndex: 0,
      fadeInFrames: 0,
      inFrame: frameIndex(1, 24),
      availableFrames: frameIndex(5, 24) - frameIndex(1, 24),
    })
    const second = pieces[2]
    expect(second).toMatchObject({ kind: 'clip', clipIndex: 1, transitionIn: 'xfade', fadeInFrames: 12 })
    // The overlapping third shot keeps its musical start; the earlier one yields.
    expect(pieces.find((piece) => piece.clipIndex === 2)?.frames).toBe(frameIndex(18, 24) - frameIndex(14, 24))
    expect(second && pieces.find((piece) => piece.clipIndex === 2)).toBeTruthy()
    expect(pieces.reduce((sum, piece) => sum + piece.frames, 0)).toBe(frameIndex(20, 24))
    expect(pieces[pieces.length - 1]).toMatchObject({ kind: 'gap' })
  })

  it('does not crossfade into a gap or a tiny region', () => {
    const pieces = buildTimelinePieces(
      [
        { start: 0, end: 0.2, sourceDuration: 0.2, transitionIn: 'cut' },
        { start: 1, end: 1.2, sourceDuration: 0.2, transitionIn: 'xfade' },
      ],
      frameIndex(2, 24),
      24
    )
    expect(pieces.filter((piece) => piece.kind === 'clip').every((piece) => piece.fadeInFrames === 0)).toBe(true)
  })

  it('preserves timeline length across a centered crossfade', () => {
    const spans = centeredFadeSpans(192, 192, 12)
    expect(spans).toEqual({ prefix: 186, fade: 12, suffix: 186, half: 6 })
    expect(spans && spans.prefix + spans.fade + spans.suffix).toBe(384)
    expect(centeredFadeSpans(10, 192, 12)).toBeNull()
  })

  it('warns when a region is longer than the trimmed source and looping is off', () => {
    expect(holdShortfallSeconds(8, 6, 'off', 24)).toBeCloseTo(2, 5)
    expect(holdShortfallSeconds(8, 6, 'repeat', 24)).toBe(0)
    expect(holdShortfallSeconds(5, 6, 'off', 24)).toBe(0)
  })

  it('leaves the default loop-and-hard-cut clip on the legacy render path', () => {
    expect(clipNeedsFrameAccurateRender({
      loopMode: 'repeat',
      sourceIn: 0,
      sourceOut: null,
      sourceDuration: 10,
      transitionIn: 'cut',
    })).toBe(false)
    expect(clipNeedsFrameAccurateRender({ loopMode: 'ping-pong', transitionIn: 'match' })).toBe(false)
    expect(clipNeedsFrameAccurateRender({ loopMode: 'off' })).toBe(true)
    expect(clipNeedsFrameAccurateRender({ loopMode: 'repeat', transitionIn: 'xfade' })).toBe(true)
    expect(clipNeedsFrameAccurateRender({
      loopMode: 'repeat',
      sourceIn: 1,
      sourceDuration: 10,
    })).toBe(true)
  })

  it('exports the last frame of the trimmed source', () => {
    expect(lastFrameTime(10, 2, 5, 24)).toBeCloseTo(timeAtFrame(frameIndex(5, 24) - 1, 24), 10)
    expect(lastFrameTime(10, 0, null, 24)).toBeCloseTo(timeAtFrame(frameIndex(10, 24) - 1, 24), 10)
  })
})
