import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import type { DetectedGrid } from '../services/beatDetect'
import {
  holdShortfallSeconds,
  snapRange,
  trimmedSeconds,
  type LoopMode,
  type SnapMode,
  type TransitionIn,
} from '../services/frameGrid'
import type { Continuity, ShotPlan, ShotPlanShot } from '../services/shotPlan'

export interface VideoSource {
  sourceId: string
  file: File
  duration: number
  width: number
  height: number
  color: string
}

export interface VideoClip {
  id: string
  sourceId: string | null
  start: number
  end: number
  /** Default is repeat: the clip loops to fill the region, as before. `off` holds the last frame. */
  loopMode: LoopMode
  sourceIn: number
  sourceOut: number | null
  shotId: string | null
  sectionId: string | null
  paintStyle: string | null
  continuity: Continuity | null
  chainFrom: string | null
  transitionIn: TransitionIn
  motion: string | null
  bars: number | null
}

/** Reverse of a 15s 1080p clip OOMs in-browser FFmpeg, so ping-pong is capped below this. */
export const PING_PONG_MAX_SOURCE_SECONDS = 15

export function sourceSupportsPingPong(duration: number | undefined | null): boolean {
  return typeof duration === 'number' && Number.isFinite(duration) && duration < PING_PONG_MAX_SOURCE_SECONDS
}

export function colorForIndex(index: number): string {
  return CLIP_COLORS[Math.abs(index) % CLIP_COLORS.length] || '#cccccc'
}

const CLIP_COLORS = [
  '#ff6b6b', '#f06595', '#cc5de8', '#845ef7', '#5c7cfa', '#339af0', '#22b8cf',
  '#20c997', '#51cf66', '#94d82d', '#fcc419', '#ff922b', '#ff6b6b', '#f783ac',
  '#da77f2', '#a55eea', '#748ffc', '#4dabf7', '#3bc9db', '#38d9a9', '#69db7c',
  '#b2f2bb', '#ffe066', '#ffc078', '#ff8787'
]

export const useEditorStore = defineStore('editor', () => {
  // State
  const mp3File = ref<File | null>(null)
  const mp3Duration = ref<number>(0)
  const videoSources = ref<VideoSource[]>([])
  const clips = ref<VideoClip[]>([])
  const isRendering = ref<boolean>(false)
  const renderProgress = ref<number>(0)
  const fps = ref(24)
  const snapMode = ref<SnapMode>('off')
  const beats = ref<number[]>([])
  const downbeats = ref<number[]>([])
  const sections = ref<ShotPlan['audio']['sections']>([])
  const lyrics = ref<ShotPlan['audio']['lyrics']>([])
  const tempoBpm = ref<number | null>(null)
  const firstDownbeat = ref(0)
  const timeSignature = ref<[number, number]>([4, 4])
  const shotPlan = ref<ShotPlan | null>(null)
  const beatSource = ref<'none' | 'plan' | 'detected'>('none')

  // Computed
  const hasMP3 = computed(() => mp3File.value !== null)
  const hasClips = computed(() => clips.value.length > 0)
  const hasAssignedClips = computed(() => clips.value.some((clip) => clip.sourceId != null))
  const canRender = computed(() => hasMP3.value && hasAssignedClips.value && !isRendering.value)
  const totalClipsDuration = computed(() =>
    clips.value.reduce((sum, clip) => sum + Math.max(0, clip.end - clip.start), 0)
  )
  const timelineSpan = computed(() => {
    const duration = mp3Duration.value
    const intervals = clips.value
      .map((clip) => {
        const start = Math.max(0, clip.start)
        const end = Math.min(duration || Infinity, clip.end)
        return [start, end] as const
      })
      .filter(([start, end]) => end > start)
      .sort((a, b) => a[0] - b[0] || a[1] - b[1])

    let span = 0
    let curStart: number | null = null
    let curEnd = 0
    for (const [start, end] of intervals) {
      if (curStart === null) {
        curStart = start
        curEnd = end
        continue
      }
      if (start <= curEnd) {
        curEnd = Math.max(curEnd, end)
      } else {
        span += curEnd - curStart
        curStart = start
        curEnd = end
      }
    }
    if (curStart !== null) span += curEnd - curStart
    return span
  })
  const clipsOverlapDuration = computed(() =>
    Math.max(0, totalClipsDuration.value - timelineSpan.value)
  )
  const spacingNeedsCorrection = computed(() => {
    if (clips.value.length === 0 || !(mp3Duration.value > 0)) return false
    if (clipsOverlapDuration.value > 0.05) return true
    const sorted = [...clips.value].sort((a, b) => a.start - b.start || a.end - b.end)
    const first = sorted[0]
    const last = sorted[sorted.length - 1]
    if (!first || !last) return false
    if (first.start > 0.05) return true
    if (last.end < mp3Duration.value - 0.05) return true
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1]
      const next = sorted[i]
      if (!prev || !next) continue
      if (Math.abs(next.start - prev.end) > 0.05) return true
    }
    return false
  })
  const clipsWithSource = computed(() => {
    return clips.value.map(clip => {
      const source = videoSources.value.find(s => s.sourceId === clip.sourceId)
      return { ...clip, source }
    })
  })
  const holdCount = computed(() => clips.value.filter((clip) => clipHoldSeconds(clip) > 0).length)
  const unassignedCount = computed(() => clips.value.filter((clip) => clip.sourceId == null).length)

  function clipHoldSeconds(clip: VideoClip): number {
    if (clip.loopMode !== 'off' || !clip.sourceId) return 0
    const source = videoSources.value.find((item) => item.sourceId === clip.sourceId)
    if (!source) return 0
    const available = trimmedSeconds(source.duration, clip.sourceIn, clip.sourceOut)
    return holdShortfallSeconds(clip.end - clip.start, available, 'off', fps.value)
  }

  function snapTargets(): number[] {
    if (snapMode.value === 'off') return []
    const base = snapMode.value === 'beat' ? beats.value : downbeats.value
    if (base.length === 0) return []
    const points = [...base, 0]
    if (mp3Duration.value > 0) points.push(mp3Duration.value)
    points.sort((a, b) => a - b)
    const unique: number[] = []
    for (const time of points) {
      if (!Number.isFinite(time) || time < 0) continue
      const previous = unique[unique.length - 1]
      if (previous == null || Math.abs(previous - time) > 1e-4) unique.push(time)
    }
    return unique
  }

  function clampOrSnap(start: number, end: number) {
    if (snapMode.value === 'off') return clampClipRange(start, end)
    const cap = mp3Duration.value > 0 ? mp3Duration.value : undefined
    const snapped = snapRange(start, end, snapTargets(), fps.value, cap)
    return clampClipRange(snapped.start, snapped.end)
  }

  // Actions
  function setMP3(file: File | null, duration: number) {
    mp3File.value = file
    mp3Duration.value = duration
    if (file && duration > 0) {
      clips.value = clips.value.flatMap((clip) => {
        const range = clampClipRange(clip.start, clip.end)
        if (range.end - range.start < 0.05) return []
        clip.start = range.start
        clip.end = range.end
        return [clip]
      })
    }
  }

  function addVideoSource(file: File, duration: number, width = 0, height = 0) {
    const newSourceColor = CLIP_COLORS[videoSources.value.length % CLIP_COLORS.length] || '#cccccc'
    const source: VideoSource = {
      sourceId: crypto.randomUUID(),
      file,
      duration,
      width: Number.isFinite(width) ? width : 0,
      height: Number.isFinite(height) ? height : 0,
      color: newSourceColor
    }
    videoSources.value.push(source)
    return source
  }

  function clampClipRange(start: number, end: number) {
    const duration = mp3Duration.value
    const maxEnd = Number.isFinite(duration) && duration > 0 ? duration : Math.max(start, end)
    const lo = Math.max(0, Math.min(start, end))
    const hi = Math.min(maxEnd, Math.max(start, end))
    return { start: lo, end: Math.max(lo, hi) }
  }

  function newClip(start: number, end: number, extra: Partial<VideoClip> = {}): VideoClip {
    return {
      id: crypto.randomUUID(),
      sourceId: extra.sourceId ?? null,
      start,
      end,
      loopMode: extra.loopMode ?? 'repeat',
      sourceIn: extra.sourceIn ?? 0,
      sourceOut: extra.sourceOut ?? null,
      shotId: extra.shotId ?? null,
      sectionId: extra.sectionId ?? null,
      paintStyle: extra.paintStyle ?? null,
      continuity: extra.continuity ?? null,
      chainFrom: extra.chainFrom ?? null,
      transitionIn: extra.transitionIn ?? 'cut',
      motion: extra.motion ?? null,
      bars: extra.bars ?? null,
    }
  }

  function addClip(sourceId: string, start: number, end: number) {
    const range = clampOrSnap(start, end)
    if (range.end - range.start < 0.05) return
    clips.value.push(newClip(range.start, range.end, { sourceId, loopMode: 'repeat' }))
  }

  function removeVideoSource(sourceId: string) {
    videoSources.value = videoSources.value.filter(s => s.sourceId !== sourceId)
    clips.value = clips.value.flatMap((clip) => {
      if (clip.sourceId !== sourceId) return [clip]
      if (clip.shotId) {
        clip.sourceId = null
        return [clip]
      }
      return []
    })
  }

  function updateClip(id: string, updates: Partial<Omit<VideoClip, 'id'>>) {
    const clip = clips.value.find(c => c.id === id)
    if (clip) {
      if (updates.sourceId !== undefined) clip.sourceId = updates.sourceId
      if (updates.start !== undefined || updates.end !== undefined) {
        const range = clampOrSnap(
          updates.start ?? clip.start,
          updates.end ?? clip.end
        )
        clip.start = range.start
        clip.end = range.end
      }
      if (updates.sourceIn !== undefined || updates.sourceOut !== undefined) {
        const source = videoSources.value.find((item) => item.sourceId === clip.sourceId)
        const duration = source?.duration
        let inPoint = updates.sourceIn ?? clip.sourceIn
        let outPoint = updates.sourceOut === undefined ? clip.sourceOut : updates.sourceOut
        if (!Number.isFinite(inPoint) || inPoint < 0) inPoint = 0
        if (duration != null && inPoint > duration) inPoint = duration
        if (outPoint != null) {
          if (!Number.isFinite(outPoint) || outPoint < inPoint) outPoint = inPoint
          if (duration != null && outPoint > duration) outPoint = duration
        }
        clip.sourceIn = inPoint
        clip.sourceOut = outPoint
      }
      if (updates.shotId !== undefined) clip.shotId = updates.shotId
      if (updates.sectionId !== undefined) clip.sectionId = updates.sectionId
      if (updates.paintStyle !== undefined) clip.paintStyle = updates.paintStyle
      if (updates.continuity !== undefined) clip.continuity = updates.continuity
      if (updates.chainFrom !== undefined) clip.chainFrom = updates.chainFrom
      if (updates.transitionIn !== undefined) clip.transitionIn = updates.transitionIn
      if (updates.motion !== undefined) clip.motion = updates.motion
      if (updates.bars !== undefined) clip.bars = updates.bars
      if (updates.loopMode !== undefined) {
        if (updates.loopMode === 'ping-pong') {
          const source = videoSources.value.find(s => s.sourceId === clip.sourceId)
          const duration = source
            ? trimmedSeconds(source.duration, clip.sourceIn, clip.sourceOut)
            : undefined
          clip.loopMode = sourceSupportsPingPong(duration) ? 'ping-pong' : 'repeat'
        } else {
          clip.loopMode = updates.loopMode
        }
      } else if (clip.loopMode === 'ping-pong') {
        const source = videoSources.value.find((item) => item.sourceId === clip.sourceId)
        const duration = source
          ? trimmedSeconds(source.duration, clip.sourceIn, clip.sourceOut)
          : undefined
        if (!sourceSupportsPingPong(duration)) clip.loopMode = 'repeat'
      }
    }
  }

  function namesMatch(fileName: string, planned: string): boolean {
    return fileName.trim().toLowerCase() === planned.trim().toLowerCase()
  }

  function sourceIdForShot(shot: ShotPlanShot, used: Set<string>): string | null {
    if (!shot.source) return null
    const match = videoSources.value.find((source) => !used.has(source.sourceId) && namesMatch(source.file.name, shot.source || ''))
    return match?.sourceId ?? null
  }

  function importShotPlan(plan: ShotPlan) {
    shotPlan.value = plan
    fps.value = plan.audio.fps
    beats.value = plan.audio.beats
    downbeats.value = plan.audio.downbeats
    sections.value = plan.audio.sections
    lyrics.value = plan.audio.lyrics
    tempoBpm.value = plan.audio.tempoBpm
    firstDownbeat.value = plan.audio.firstDownbeat
    timeSignature.value = plan.audio.timeSignature
    beatSource.value = 'plan'
    if (plan.audio.downbeats.length > 0) snapMode.value = 'downbeat'
    else if (plan.audio.beats.length > 0) snapMode.value = 'beat'

    const cap = mp3Duration.value > 0 ? mp3Duration.value : undefined
    const used = new Set<string>()
    clips.value = []
    for (const shot of plan.shots) {
      const range = snapRange(shot.start, shot.end, [], plan.audio.fps, cap)
      if (range.end - range.start < 1 / plan.audio.fps) continue
      const sourceId = sourceIdForShot(shot, used)
      if (sourceId) used.add(sourceId)
      clips.value.push(newClip(range.start, range.end, {
        sourceId,
        loopMode: 'repeat',
        shotId: shot.id,
        sectionId: shot.sectionId,
        paintStyle: shot.paintStyle,
        continuity: shot.continuity,
        chainFrom: shot.chainFrom,
        transitionIn: shot.transitionIn,
        motion: shot.motion,
        bars: shot.bars,
      }))
    }
  }

  function assignSourcesInOrder() {
    const ordered = [...clips.value].sort((a, b) => a.start - b.start || a.end - b.end)
    const used = new Set(ordered.flatMap((clip) => clip.sourceId ? [clip.sourceId] : []))
    const planShots = shotPlan.value?.shots ?? []
    for (const clip of ordered) {
      if (clip.sourceId || !clip.shotId) continue
      const shot = planShots.find((item) => item.id === clip.shotId)
      if (!shot) continue
      const sourceId = sourceIdForShot(shot, used)
      if (!sourceId) continue
      clip.sourceId = sourceId
      used.add(sourceId)
    }
    const remaining = videoSources.value.filter((source) => !used.has(source.sourceId))
    let index = 0
    for (const clip of ordered) {
      if (clip.sourceId) continue
      const source = remaining[index]
      if (!source) break
      clip.sourceId = source.sourceId
      index += 1
    }
  }

  function assignSource(clipId: string, sourceId: string) {
    const clip = clips.value.find((item) => item.id === clipId)
    const source = videoSources.value.find((item) => item.sourceId === sourceId)
    if (!clip || !source) return
    clip.sourceId = sourceId
    if (clip.sourceOut != null && clip.sourceOut > source.duration) clip.sourceOut = null
  }

  function setSnapMode(mode: SnapMode) {
    snapMode.value = mode
  }

  function snapClipRange(start: number, end: number) {
    return clampOrSnap(start, end)
  }

  function snapAllEdges() {
    if (snapMode.value === 'off') return
    for (const clip of clips.value) {
      const range = clampOrSnap(clip.start, clip.end)
      clip.start = range.start
      clip.end = range.end
    }
  }

  function setDetectedGrid(grid: DetectedGrid) {
    beats.value = grid.beats
    downbeats.value = grid.downbeats
    tempoBpm.value = grid.tempoBpm > 0 ? grid.tempoBpm : null
    firstDownbeat.value = grid.firstDownbeat
    timeSignature.value = grid.timeSignature
    beatSource.value = 'detected'
  }

  function tileSourcesOnTimeline() {
    if (!mp3Duration.value || videoSources.value.length === 0) return
    clips.value = []
    let t = 0
    let i = 0
    const sources = videoSources.value
    while (t < mp3Duration.value - 0.05) {
      const source = sources[i % sources.length]
      if (!source) break
      const end = Math.min(t + source.duration, mp3Duration.value)
      if (end - t < 0.05) break
      addClip(source.sourceId, t, end)
      t = end
      i += 1
    }
  }

  /**
   * Close gaps and overlaps while keeping stretched region lengths as close
   * as possible to what you drew. Empty space is filled by growing into it.
   * Overlaps do not shrink a stretched clip: the other clip moves or yields.
   */
  function correctClipSpacing() {
    const duration = mp3Duration.value
    if (!duration || clips.value.length === 0) return

    const MIN = 0.05
    const STRETCH_EPS = 0.25
    const sorted = [...clips.value].sort((a, b) => a.start - b.start || a.end - b.end)
    const first = sorted[0]
    const last = sorted[sorted.length - 1]
    if (!first || !last) return

    const sourceDurationOf = (clip: VideoClip) => {
      const source = videoSources.value.find((item) => item.sourceId === clip.sourceId)
      return source?.duration ?? (clip.end - clip.start)
    }
    const lengthOf = (clip: VideoClip) => Math.max(MIN, clip.end - clip.start)
    const stretchedIds = new Set(
      sorted
        .filter((clip) => lengthOf(clip) > sourceDurationOf(clip) + STRETCH_EPS)
        .map((clip) => clip.id)
    )
    const isStretched = (clip: VideoClip) => stretchedIds.has(clip.id)

    const applyLength = (clip: VideoClip, start: number, length: number) => {
      clip.start = start
      clip.end = start + length
    }

    const resolveOverlap = (a: VideoClip, b: VideoClip) => {
      const bLen = lengthOf(b)
      if (isStretched(b) && !isStretched(a)) {
        a.end = b.start
        return
      }
      applyLength(b, a.end, bLen)
    }

    const fillGap = (a: VideoClip, b: VideoClip) => {
      const gap = b.start - a.end
      if (gap <= MIN) return
      const aStretch = isStretched(a)
      const bStretch = isStretched(b)
      const bLen = lengthOf(b)
      if (aStretch && !bStretch) {
        applyLength(b, a.end, bLen)
      } else if (bStretch && !aStretch) {
        a.end = b.start
      } else if (aStretch && bStretch) {
        const half = gap / 2
        a.end += half
        b.start -= half
      } else {
        a.end = b.start
      }
    }

    for (let pass = 0; pass < sorted.length; pass++) {
      let moved = false
      for (let i = 0; i < sorted.length - 1; i++) {
        const a = sorted[i]
        const b = sorted[i + 1]
        if (!a || !b) continue
        if (b.start < a.end - MIN) {
          resolveOverlap(a, b)
          moved = true
        }
      }
      if (!moved) break
    }

    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i]
      const b = sorted[i + 1]
      if (!a || !b) continue
      if (b.start >= a.end - MIN) fillGap(a, b)
    }

    first.start = 0
    if (last.end < duration) last.end = duration

    if (last.end > duration + MIN) {
      const overflow = last.end - duration
      if (first.start >= overflow) {
        for (const clip of sorted) {
          clip.start -= overflow
          clip.end -= overflow
        }
      } else {
        const lengths = sorted.map(lengthOf)
        const total = lengths.reduce((sum, value) => sum + value, 0)
        const scale = total > 0 ? duration / total : 1
        let t = 0
        for (let i = 0; i < sorted.length; i++) {
          const clip = sorted[i]
          const len = (lengths[i] ?? MIN) * scale
          if (!clip) continue
          applyLength(clip, t, len)
          t += len
        }
        last.end = duration
      }
    }

    clips.value = sorted.flatMap((clip) => {
      const range = clampClipRange(clip.start, clip.end)
      if (range.end - range.start < MIN) return []
      clip.start = range.start
      clip.end = range.end
      return [clip]
    })
  }

  function removeClip(id: string) {
    clips.value = clips.value.filter(c => c.id !== id)
  }

  function updateClipPosition(id: string, start: number, end: number) {
    updateClip(id, { start, end })
  }

  function clearAll() {
    mp3File.value = null
    mp3Duration.value = 0
    videoSources.value = []
    clips.value = []
    isRendering.value = false
    renderProgress.value = 0
    fps.value = 24
    snapMode.value = 'off'
    beats.value = []
    downbeats.value = []
    sections.value = []
    lyrics.value = []
    tempoBpm.value = null
    firstDownbeat.value = 0
    timeSignature.value = [4, 4]
    shotPlan.value = null
    beatSource.value = 'none'
  }

  function setRendering(value: boolean) {
    isRendering.value = value
    if (!value) {
      renderProgress.value = 0
    }
  }

  function setRenderProgress(value: number) {
    renderProgress.value = value
  }

  return {
    // State
    mp3File,
    mp3Duration,
    videoSources,
    clips,
    isRendering,
    renderProgress,
    fps,
    snapMode,
    beats,
    downbeats,
    sections,
    lyrics,
    tempoBpm,
    firstDownbeat,
    timeSignature,
    shotPlan,
    beatSource,
    // Computed
    hasMP3,
    hasClips,
    hasAssignedClips,
    canRender,
    totalClipsDuration,
    timelineSpan,
    clipsOverlapDuration,
    spacingNeedsCorrection,
    clipsWithSource,
    holdCount,
    unassignedCount,
    // Actions
    setMP3,
    addVideoSource,
    addClip,
    tileSourcesOnTimeline,
    correctClipSpacing,
    removeVideoSource,
    updateClip,
    removeClip,
    updateClipPosition,
    clearAll,
    setRendering,
    setRenderProgress,
    importShotPlan,
    assignSourcesInOrder,
    assignSource,
    setSnapMode,
    snapClipRange,
    snapAllEdges,
    setDetectedGrid,
    clipHoldSeconds,
  }
})