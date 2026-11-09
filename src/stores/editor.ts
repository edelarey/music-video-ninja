import { defineStore } from 'pinia'
import { ref, computed } from 'vue'

export interface VideoSource {
  sourceId: string
  file: File
  duration: number
  color: string
}

export interface VideoClip {
  id: string
  sourceId: string
  start: number
  end: number
  loopMode: 'repeat' | 'ping-pong'
}

/** Reverse of a 15s 1080p clip OOMs in-browser FFmpeg, so ping-pong is capped below this. */
export const PING_PONG_MAX_SOURCE_SECONDS = 15

export function sourceSupportsPingPong(duration: number | undefined | null): boolean {
  return typeof duration === 'number' && Number.isFinite(duration) && duration < PING_PONG_MAX_SOURCE_SECONDS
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

  // Computed
  const hasMP3 = computed(() => mp3File.value !== null)
  const hasClips = computed(() => clips.value.length > 0)
  const canRender = computed(() => hasMP3.value && hasClips.value && !isRendering.value)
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

  function addVideoSource(file: File, duration: number) {
    const newSourceColor = CLIP_COLORS[videoSources.value.length % CLIP_COLORS.length] || '#cccccc'
    const source: VideoSource = {
      sourceId: crypto.randomUUID(),
      file,
      duration,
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

  function addClip(sourceId: string, start: number, end: number) {
    const range = clampClipRange(start, end)
    if (range.end - range.start < 0.05) return
    const clip: VideoClip = {
      id: crypto.randomUUID(),
      sourceId,
      start: range.start,
      end: range.end,
      loopMode: 'repeat'
    }
    clips.value.push(clip)
  }

  function removeVideoSource(sourceId: string) {
    videoSources.value = videoSources.value.filter(s => s.sourceId !== sourceId)
    clips.value = clips.value.filter(c => c.sourceId !== sourceId)
  }

  function updateClip(id: string, updates: Partial<Omit<VideoClip, 'id' | 'sourceId'>>) {
    const clip = clips.value.find(c => c.id === id)
    if (clip) {
      if (updates.start !== undefined || updates.end !== undefined) {
        const range = clampClipRange(
          updates.start ?? clip.start,
          updates.end ?? clip.end
        )
        clip.start = range.start
        clip.end = range.end
      }
      if (updates.loopMode !== undefined) {
        if (updates.loopMode === 'ping-pong') {
          const source = videoSources.value.find(s => s.sourceId === clip.sourceId)
          clip.loopMode = sourceSupportsPingPong(source?.duration) ? 'ping-pong' : 'repeat'
        } else {
          clip.loopMode = updates.loopMode
        }
      }
    }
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
    // Computed
    hasMP3,
    hasClips,
    canRender,
    totalClipsDuration,
    timelineSpan,
    clipsOverlapDuration,
    spacingNeedsCorrection,
    clipsWithSource,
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
    setRenderProgress
  }
})