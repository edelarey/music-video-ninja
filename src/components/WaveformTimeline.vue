<template>
  <div class="waveform-timeline">
    <div v-if="!store.hasMP3" class="no-mp3">
      <p>Upload an MP3 file to see the waveform</p>
    </div>
    <div
      v-else
      class="waveform-container"
      @dragover.prevent="handleDragOver"
      @dragleave.prevent="handleDragLeave"
      @drop.prevent="handleDrop"
      :class="{ 'drop-active': isDragOver }"
    >
      <div class="playback-controls">
        <button @click="rewind" class="control-btn" title="Rewind 5s">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor">
            <path d="M11 18V6l-8.5 6 8.5 6zm.5-6 8.5 6V6l-8.5 6z"/>
          </svg>
        </button>
        <button @click="togglePlayPause" class="control-btn play-btn" :title="isPlaying ? 'Pause' : 'Play'">
          <svg v-if="!isPlaying" width="24" height="24" viewBox="0 0 24 24" fill="currentColor">
            <path d="M8 5v14l11-7z"/>
          </svg>
          <svg v-else width="24" height="24" viewBox="0 0 24 24" fill="currentColor">
            <path d="M6 4h4v16H6V4zm8 0h4v16h-4V4z"/>
          </svg>
        </button>
        <button @click="fastForward" class="control-btn" title="Fast-forward 5s">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor">
            <path d="M4 18l8.5-6L4 6v12zm9-12v12l8.5-6L13 6z"/>
          </svg>
        </button>
        <button @click="stop" class="control-btn" title="Stop">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor">
            <path d="M6 6h12v12H6z"/>
          </svg>
        </button>
        <div class="time-display">
          <span class="current-time">{{ formatDuration(currentTime) }}</span>
          <span class="separator">/</span>
          <span class="total-time">{{ formatDuration(store.mp3Duration) }}</span>
        </div>
        <div class="volume-control">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
            <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02z"/>
          </svg>
          <input
            type="range"
            min="0"
            max="100"
            v-model="volume"
            @input="updateVolume"
            class="volume-slider"
          />
        </div>
      </div>
      
      <div class="wave-stack">
        <div v-if="store.sections.length" class="section-track">
          <div
            v-for="section in store.sections"
            :key="section.id"
            class="section-block"
            :class="section.energy || 'mid'"
            :style="spanStyle(section.start, section.end)"
            :title="section.label"
          >
            <span>{{ section.label }}</span>
          </div>
        </div>
        <div class="wave-layer">
          <div ref="waveformRef" class="waveform"></div>
          <div v-if="beatTicks.length" class="beat-grid" aria-hidden="true">
            <span
              v-for="tick in beatTicks"
              :key="tick.key"
              class="beat-tick"
              :class="{ downbeat: tick.downbeat }"
              :style="{ left: tick.left }"
            />
          </div>
        </div>
        <div v-if="lyricMarks.length" class="lyric-track">
          <span
            v-for="lyric in lyricMarks"
            :key="lyric.key"
            class="lyric-mark"
            :style="{ left: lyric.left }"
            :title="lyric.text"
          >{{ lyric.text }}</span>
        </div>
      </div>
      
      <div class="timeline-info">
        <p>Duration: {{ formatDuration(store.mp3Duration) }}</p>
        <p v-if="store.clips.length > 0">
          Clips on Timeline: {{ store.clips.length }} |
          Coverage: {{ formatDuration(store.timelineSpan) }} / {{ formatDuration(store.mp3Duration) }}
          <span v-if="store.clipsOverlapDuration > 0.5">
            · overlaps {{ formatDuration(store.clipsOverlapDuration) }}
          </span>
        </p>
        <div class="timeline-actions">
          <button
            v-if="store.clips.length > 0"
            type="button"
            class="spacing-btn"
            :title="store.spacingNeedsCorrection
              ? 'Close gaps and overlaps. Stretched clips keep their length.'
              : 'Timeline is already packed. Click anyway if you have tweaked clips.'"
            @click="correctSpacing"
          >
            Correct spacing
          </button>
          <button
            v-if="store.videoSources.length > 0"
            type="button"
            class="fill-btn"
            @click="fillTimeline"
          >
            Fill song with clips
          </button>
          <div class="snap-control" role="group" aria-label="Snap region edges">
            <span>Snap</span>
            <button type="button" :class="{ active: store.snapMode === 'off' }" @click="store.setSnapMode('off')">Off</button>
            <button type="button" :class="{ active: store.snapMode === 'downbeat' }" @click="store.setSnapMode('downbeat')">Downbeats</button>
            <button type="button" :class="{ active: store.snapMode === 'beat' }" @click="store.setSnapMode('beat')">Beats</button>
          </div>
          <button
            v-if="store.snapMode !== 'off'"
            type="button"
            class="spacing-btn"
            @click="store.snapAllEdges()"
          >
            Snap edges
          </button>
        </div>
      </div>

      <p v-if="store.tempoBpm" class="grid-note">
        {{ store.tempoBpm }} BPM · {{ store.fps }} fps
        <span v-if="store.beatSource === 'plan'">· from the shot plan</span>
        <span v-else-if="store.beatSource === 'detected'">· detected in the browser</span>
        <span v-if="store.snapMode === 'off'">· snapping is off</span>
      </p>

      <div v-if="selectedClip" class="selected-clip-details">
        <div class="details-header">
          <span class="details-label">Selected clip</span>
          <span class="filename">{{ selectedHeading }}</span>
        </div>
        <dl v-if="selectedClip.source" class="details-grid">
          <div class="detail">
            <dt>Length</dt>
            <dd>{{ formatDuration(selectedClip.end - selectedClip.start) }}</dd>
          </div>
          <div class="detail">
            <dt>Range</dt>
            <dd>{{ formatDuration(selectedClip.start) }} – {{ formatDuration(selectedClip.end) }}</dd>
          </div>
          <div class="detail">
            <dt>Source</dt>
            <dd>{{ formatDuration(selectedClip.source.duration) }}</dd>
          </div>
        </dl>
        <div class="clip-controls">
          <label class="checkbox-label" :class="{ disabled: !pingPongAllowed }">
            <input
              type="checkbox"
              :checked="selectedClip.loopMode === 'ping-pong' && pingPongAllowed"
              :disabled="!pingPongAllowed"
              :title="pingPongAllowed ? 'Play forward then reverse' : `Unavailable for source clips ${PING_PONG_MAX_SOURCE_SECONDS} seconds or longer`"
              @change="(e) => updateLoopMode((e.target as HTMLInputElement).checked)"
            >
            <span>Ping-Pong Loop</span>
          </label>
          <span v-if="!pingPongAllowed" class="ping-pong-hint">
            Off for sources {{ PING_PONG_MAX_SOURCE_SECONDS }}s+
          </span>
        </div>
        <p v-if="!selectedClip.source" class="ping-pong-hint">Drag a clip onto this region to assign it.</p>
        <details class="shot-tools">
          <summary>Trim, hold, and last frame</summary>
          <div v-if="selectedClip.source" class="trim-row">
            <label>
              Source in
              <input
                type="number"
                min="0"
                step="0.001"
                :value="selectedClip.sourceIn.toFixed(3)"
                @change="(event) => setSourceIn((event.target as HTMLInputElement).value)"
              >
            </label>
            <label>
              Source out
              <input
                type="number"
                min="0"
                step="0.001"
                :placeholder="selectedClip.source.duration.toFixed(3)"
                :value="selectedClip.sourceOut == null ? '' : selectedClip.sourceOut.toFixed(3)"
                @change="(event) => setSourceOut((event.target as HTMLInputElement).value)"
              >
            </label>
          </div>
          <label class="checkbox-label">
            <input
              type="checkbox"
              :checked="selectedClip.loopMode === 'off'"
              @change="(event) => setHold((event.target as HTMLInputElement).checked)"
            >
            <span>Hold the last frame instead of looping</span>
          </label>
          <p v-if="selectedHold > 0" class="hold-warn">
            This region is longer than the trimmed source. It will hold the last frame. Turn hold off to loop-fill it, shorten the region, or generate a continuation.
          </p>
          <p v-if="selectedClip.motion" class="ping-pong-hint">{{ selectedClip.motion }}</p>
          <button
            v-if="selectedClip.source"
            type="button"
            class="spacing-btn"
            @click="exportSelectedFrame"
          >
            Export last frame
          </button>
        </details>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, watch, onBeforeUnmount, computed } from 'vue'
import WaveSurfer from 'wavesurfer.js'
import RegionsPlugin from 'wavesurfer.js/dist/plugins/regions.js'
import { useEditorStore, sourceSupportsPingPong, PING_PONG_MAX_SOURCE_SECONDS, colorForIndex } from '../stores/editor'
import { lastFrameTime, trimmedSeconds } from '../services/frameGrid'
import { captureVideoFrame, downloadBlob } from '../services/frameExport'
import { regionLabel, shotPngName } from '../services/shotPlan'

const store = useEditorStore()
const waveformRef = ref<HTMLDivElement | null>(null)
let wavesurfer: WaveSurfer | null = null
let regionsPlugin: RegionsPlugin | null = null

const isPlaying = ref(false)
const currentTime = ref(0)
const volume = ref(80)
const isDragOver = ref(false)
const selectedRegionId = ref<string | null>(null)
const snappingIds = new Set<string>()

const selectedClip = computed(() => {
  if (!selectedRegionId.value) return null
  return store.clipsWithSource.find(c => c.id === selectedRegionId.value)
})

const pingPongAllowed = computed(() => {
  const source = selectedClip.value?.source
  if (!source) return false
  const clip = selectedClip.value
  if (!clip) return false
  return sourceSupportsPingPong(trimmedSeconds(source.duration, clip.sourceIn, clip.sourceOut))
})

const selectedHeading = computed(() => {
  const clip = selectedClip.value
  if (!clip) return ''
  if (clip.shotId && clip.source) return `${clip.shotId} · ${clip.source.file.name}`
  if (clip.shotId) return clip.shotId
  return clip.source?.file.name || 'Clip'
})

const selectedHold = computed(() => {
  const clip = selectedClip.value
  if (!clip) return 0
  return store.clipHoldSeconds(clip)
})

const beatTicks = computed(() => {
  const duration = store.mp3Duration
  if (!(duration > 0)) return []
  const marks = new Map<string, { time: number; downbeat: boolean }>()
  for (const time of store.beats) {
    if (time < -0.001 || time > duration + 0.001) continue
    marks.set(time.toFixed(4), { time, downbeat: false })
  }
  for (const time of store.downbeats) {
    if (time < -0.001 || time > duration + 0.001) continue
    marks.set(time.toFixed(4), { time, downbeat: true })
  }
  return [...marks.values()]
    .sort((a, b) => a.time - b.time)
    .map((tick) => ({
      key: tick.time.toFixed(4),
      downbeat: tick.downbeat,
      left: `${(tick.time / duration) * 100}%`,
    }))
})

const lyricMarks = computed(() => {
  const duration = store.mp3Duration
  if (!(duration > 0)) return []
  return store.lyrics
    .filter((lyric) => lyric.start >= -0.001 && lyric.start <= duration + 0.001)
    .map((lyric, index) => ({
      key: `${lyric.start}-${index}`,
      text: lyric.text,
      left: `${(Math.max(0, lyric.start) / duration) * 100}%`,
    }))
})

const spanStyle = (start: number, end: number) => {
  const duration = store.mp3Duration
  if (!(duration > 0)) return { display: 'none' }
  const left = Math.max(0, Math.min(1, start / duration))
  const right = Math.max(left, Math.min(1, end / duration))
  return {
    left: `${left * 100}%`,
    width: `${Math.max(0.4, (right - left) * 100)}%`,
  }
}

const updateLoopMode = (isPingPong: boolean) => {
  if (!selectedRegionId.value) return
  if (isPingPong && !pingPongAllowed.value) return
  store.updateClip(selectedRegionId.value, {
    loopMode: isPingPong ? 'ping-pong' : 'repeat'
  })
}

watch(selectedClip, (clip) => {
  if (!clip?.source) return
  const available = trimmedSeconds(clip.source.duration, clip.sourceIn, clip.sourceOut)
  if (clip.loopMode === 'ping-pong' && !sourceSupportsPingPong(available)) {
    store.updateClip(clip.id, { loopMode: 'repeat' })
  }
})

const setHold = (hold: boolean) => {
  if (!selectedRegionId.value) return
  store.updateClip(selectedRegionId.value, { loopMode: hold ? 'off' : 'repeat' })
}

const setSourceIn = (value: string) => {
  if (!selectedRegionId.value) return
  const next = Number(value)
  if (!Number.isFinite(next)) return
  store.updateClip(selectedRegionId.value, { sourceIn: next })
}

const setSourceOut = (value: string) => {
  if (!selectedRegionId.value) return
  if (!value.trim()) {
    store.updateClip(selectedRegionId.value, { sourceOut: null })
    return
  }
  const next = Number(value)
  if (!Number.isFinite(next)) return
  store.updateClip(selectedRegionId.value, { sourceOut: next })
}

const exportSelectedFrame = async () => {
  const clip = selectedClip.value
  if (!clip?.source) return
  const index = store.clips.findIndex((item) => item.id === clip.id)
  const time = lastFrameTime(clip.source.duration, clip.sourceIn, clip.sourceOut, store.fps)
  try {
    const blob = await captureVideoFrame(clip.source.file, time)
    downloadBlob(blob, shotPngName(clip.shotId, Math.max(0, index)))
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not export that frame.'
    alert(message)
  }
}

const initWavesurfer = () => {
  if (!waveformRef.value || !store.mp3File) return

  regionsPlugin = RegionsPlugin.create()

  wavesurfer = WaveSurfer.create({
    container: waveformRef.value,
    waveColor: '#646cff',
    progressColor: '#535bf2',
    cursorColor: '#213547',
    height: 128,
    barWidth: 2,
    barGap: 1,
    barRadius: 2,
    plugins: [regionsPlugin]
  })

  const url = URL.createObjectURL(store.mp3File)
  wavesurfer.load(url)

  wavesurfer.on('ready', () => {
    URL.revokeObjectURL(url)
    const decoded = wavesurfer?.getDuration()
    if (store.mp3File && typeof decoded === 'number' && Number.isFinite(decoded) && decoded > 0) {
      store.setMP3(store.mp3File, decoded)
    }
    updateRegions()
    wavesurfer?.setVolume(volume.value / 100)
  })

  // Update playback state
  wavesurfer.on('play', () => {
    isPlaying.value = true
  })

  wavesurfer.on('pause', () => {
    isPlaying.value = false
  })

  wavesurfer.on('finish', () => {
    isPlaying.value = false
  })

  wavesurfer.on('timeupdate', (time) => {
    currentTime.value = time
  })

  // Handle region updates
  if (regionsPlugin) {
    regionsPlugin.on('region-updated', (region) => {
      if (store.snapMode === 'off') {
        store.updateClipPosition(region.id, region.start, region.end)
        return
      }
      if (snappingIds.has(region.id)) return
      const snapped = store.snapClipRange(region.start, region.end)
      const moved = Math.abs(snapped.start - region.start) > 1e-4 || Math.abs(snapped.end - region.end) > 1e-4
      if (moved) {
        snappingIds.add(region.id)
        region.setOptions({ start: snapped.start, end: snapped.end })
        snappingIds.delete(region.id)
      }
      store.updateClipPosition(region.id, snapped.start, snapped.end)
    })

    regionsPlugin.on('region-removed', (region) => {
      if (region.id === selectedRegionId.value) {
        selectedRegionId.value = null
      }
    })

    regionsPlugin.on('region-clicked', (region, e: MouseEvent) => {
      e.stopPropagation()
      
      if (selectedRegionId.value && regionsPlugin) {
        const oldRegion = regionsPlugin.getRegions().find(r => r.id === selectedRegionId.value)
        oldRegion?.element?.classList.remove('selected')
      }

      selectedRegionId.value = region.id
      region.element?.classList.add('selected')
    })
  }
}

const rewind = () => {
  if (!wavesurfer) return
  wavesurfer.skip(-5)
}

const fastForward = () => {
  if (!wavesurfer) return
  wavesurfer.skip(5)
}

const togglePlayPause = () => {
  if (!wavesurfer) return
  
  if (isPlaying.value) {
    wavesurfer.pause()
  } else {
    wavesurfer.play()
  }
}

const stop = () => {
  if (!wavesurfer) return
  wavesurfer.stop()
  currentTime.value = 0
  isPlaying.value = false
}

const updateVolume = () => {
  if (!wavesurfer) return
  wavesurfer.setVolume(volume.value / 100)
}

const updateRegions = () => {
  if (!regionsPlugin) return

  // Clear existing regions
  regionsPlugin.clearRegions()

  // Add regions for each clip
  store.clipsWithSource.forEach((clip, index) => {
    const hold = store.clipHoldSeconds(clip) > 0
    const content = clip.shotId || clip.loopMode === 'off' || !clip.source
      ? regionLabel({
          shotId: clip.shotId,
          paintStyle: clip.paintStyle,
          continuity: clip.continuity,
          transitionIn: clip.transitionIn,
          fileName: clip.source?.file.name,
          hold,
          unassigned: !clip.source,
        })
      : clip.source.file.name
    regionsPlugin?.addRegion({
      id: clip.id,
      start: clip.start,
      end: clip.end,
      color: (clip.source?.color || colorForIndex(index)) + '40',
      drag: true,
      resize: true,
      content,
    })
  })

  // Re-apply selection style if it exists
  if (selectedRegionId.value && regionsPlugin) {
    const selectedRegion = regionsPlugin.getRegions().find(r => r.id === selectedRegionId.value)
    if (selectedRegion) {
      selectedRegion.element?.classList.add('selected')
    }
  }
}

const formatDuration = (seconds: number): string => {
  const total = Math.max(0, Math.round(Number(seconds) || 0))
  const mins = Math.floor(total / 60)
  const secs = total % 60
  return `${mins}:${secs.toString().padStart(2, '0')}`
}

const fillTimeline = () => {
  if (store.videoSources.length === 0 || !store.mp3Duration) return
  if (store.clips.length > 0) {
    const ok = confirm('Replace the clips on the timeline by tiling every source to fill the song, with no overlaps?')
    if (!ok) return
  }
  store.tileSourcesOnTimeline()
}

const correctSpacing = () => {
  store.correctClipSpacing()
}

const handleDragOver = () => {
  isDragOver.value = true
}

const handleDragLeave = () => {
  isDragOver.value = false
}

const handleDrop = (event: DragEvent) => {
  isDragOver.value = false
  if (!event.dataTransfer || !wavesurfer || !waveformRef.value) return

  const sourceId = event.dataTransfer.getData('text/plain')
  const source = store.videoSources.find(s => s.sourceId === sourceId)
  if (!source) return

  const duration = Math.min(
    wavesurfer.getDuration() || store.mp3Duration,
    store.mp3Duration || wavesurfer.getDuration()
  )
  if (!Number.isFinite(duration) || duration <= 0) return

  const rect = waveformRef.value.getBoundingClientRect()
  const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
  const dropTime = duration * ratio
  const placeholder = store.clips.find((clip) => !clip.sourceId && dropTime >= clip.start && dropTime < clip.end)
  if (placeholder) {
    store.assignSource(placeholder.id, sourceId)
    return
  }
  store.addClip(sourceId, dropTime, dropTime + source.duration)
}

// Watch for MP3 file changes
watch(() => store.mp3File, (newFile) => {
  if (wavesurfer) {
    wavesurfer.destroy()
    wavesurfer = null
  }
  if (newFile) {
    setTimeout(() => initWavesurfer(), 100)
  }
})

// Watch for clip changes
watch(() => store.clips, () => {
  if (wavesurfer) {
    updateRegions()
  }
}, { deep: true })

const handleKeyDown = (event: KeyboardEvent) => {
  if (event.key === 'Delete' && selectedRegionId.value) {
    store.removeClip(selectedRegionId.value)
  }
}

onMounted(() => {
  if (store.hasMP3) {
    initWavesurfer()
  }
  window.addEventListener('keydown', handleKeyDown)
})

onBeforeUnmount(() => {
  if (wavesurfer) {
    wavesurfer.destroy()
  }
  window.removeEventListener('keydown', handleKeyDown)
})
</script>

<style scoped>
.waveform-timeline {
  width: 100%;
  background: white;
  border-radius: 8px;
  padding: 1.5rem;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.1);
}

.no-mp3 {
  text-align: center;
  padding: 3rem 1rem;
  color: #888;
}

.no-mp3 p {
  margin: 0;
  font-size: 1rem;
}

.waveform-container {
  width: 100%;
  position: relative;
  transition: all 0.2s ease;
}

.waveform-container.drop-active {
  box-shadow: 0 0 0 4px #4ecdc4;
  border-radius: 8px;
}

.waveform-container.drop-active::after {
  content: 'Drop video clip here';
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: rgba(78, 205, 196, 0.7);
  color: white;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 1.5rem;
  font-weight: bold;
  pointer-events: none;
  border-radius: 8px;
}

.playback-controls {
  display: flex;
  align-items: center;
  gap: 1rem;
  margin-bottom: 1rem;
  padding: 0.75rem;
  background: rgba(100, 108, 255, 0.05);
  border-radius: 8px;
  flex-wrap: wrap;
}

.control-btn {
  width: 40px;
  height: 40px;
  border: none;
  background: #646cff;
  color: white;
  border-radius: 50%;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all 0.2s ease;
  flex-shrink: 0;
}

.control-btn:hover {
  background: #535bf2;
  transform: scale(1.05);
}

.control-btn:active {
  transform: scale(0.95);
}

.play-btn {
  width: 48px;
  height: 48px;
}

.time-display {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  font-family: 'Courier New', monospace;
  font-size: 0.95rem;
  color: #213547;
  font-weight: 500;
  min-width: 120px;
}

.separator {
  color: #888;
}

.volume-control {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin-left: auto;
  color: #646cff;
}

.volume-slider {
  width: 100px;
  height: 4px;
  -webkit-appearance: none;
  appearance: none;
  background: #ddd;
  border-radius: 2px;
  outline: none;
}

.volume-slider::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 16px;
  height: 16px;
  background: #646cff;
  cursor: pointer;
  border-radius: 50%;
  transition: background 0.2s ease;
}

.volume-slider::-webkit-slider-thumb:hover {
  background: #535bf2;
}

.volume-slider::-moz-range-thumb {
  width: 16px;
  height: 16px;
  background: #646cff;
  cursor: pointer;
  border-radius: 50%;
  border: none;
  transition: background 0.2s ease;
}

.volume-slider::-moz-range-thumb:hover {
  background: #535bf2;
}

.waveform {
  width: 100%;
  margin-bottom: 1rem;
  cursor: pointer;
}

/* This is a deep selector to style the region element inside WaveSurfer */
:deep(.waveform .selected) {
  outline: 2px solid #ff4444;
  box-shadow: 0 0 10px rgba(255, 68, 68, 0.7);
  z-index: 10 !important; /* Ensure selected region is on top */
}

.timeline-info {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding-top: 0.5rem;
  border-top: 1px solid #e0e0e0;
  gap: 1rem;
  flex-wrap: wrap;
}

.timeline-info p {
  margin: 0;
  font-size: 0.9rem;
  color: #666;
}

.timeline-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}

.spacing-btn,
.fill-btn {
  padding: 0.35rem 0.75rem;
  font-size: 0.85rem;
  font-weight: 600;
  border-radius: 6px;
  cursor: pointer;
}

.fill-btn {
  color: #fff;
  background: #646cff;
  border: none;
}

.fill-btn:hover {
  background: #535bf2;
}

.spacing-btn {
  color: #213547;
  background: #fff;
  border: 1px solid #646cff;
}

.spacing-btn:hover {
  background: rgba(100, 108, 255, 0.1);
}

.snap-control {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  font-size: 0.8rem;
  color: #666;
}

.snap-control button {
  padding: 0.3rem 0.55rem;
  border: 1px solid #ccc;
  background: #fff;
  border-radius: 6px;
  cursor: pointer;
  color: #213547;
}

.snap-control button.active {
  border-color: #646cff;
  background: rgba(100, 108, 255, 0.15);
  font-weight: 700;
}

.grid-note {
  margin: 0.5rem 0 0;
  font-size: 0.85rem;
  color: #666;
}

.wave-stack {
  width: 100%;
}

.section-track {
  position: relative;
  height: 1.4rem;
  margin-bottom: 0.35rem;
}

.section-block {
  position: absolute;
  top: 0;
  height: 100%;
  overflow: hidden;
  border-radius: 4px;
  font-size: 0.72rem;
  font-weight: 700;
  line-height: 1.4rem;
  padding: 0 0.35rem;
  color: #213547;
  background: rgba(100, 108, 255, 0.16);
  box-sizing: border-box;
}

.section-block.low {
  background: rgba(32, 201, 151, 0.28);
}

.section-block.high {
  background: rgba(255, 107, 107, 0.28);
}

.section-block.medium,
.section-block.mid {
  background: rgba(252, 196, 25, 0.32);
}

.wave-layer {
  position: relative;
}

.beat-grid {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

.beat-tick {
  position: absolute;
  top: 0;
  width: 1px;
  height: 22%;
  background: rgba(33, 53, 71, 0.35);
}

.beat-tick.downbeat {
  height: 100%;
  background: rgba(33, 53, 71, 0.5);
}

.lyric-track {
  position: relative;
  min-height: 1.4rem;
  margin-top: 0.25rem;
}

.lyric-mark {
  position: absolute;
  top: 0;
  max-width: 8rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 0.72rem;
  color: #535bf2;
}

.shot-tools {
  flex: 1 1 100%;
  margin-top: 0.25rem;
}

.shot-tools summary {
  cursor: pointer;
  font-size: 0.85rem;
  font-weight: 600;
  color: #535bf2;
}

.trim-row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem;
  margin: 0.6rem 0;
}

.trim-row label {
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
  font-size: 0.75rem;
  color: #666;
}

.trim-row input {
  width: 7rem;
  padding: 0.3rem 0.4rem;
  border: 1px solid #ccc;
  border-radius: 6px;
  font: inherit;
}

.hold-warn {
  margin: 0.4rem 0;
  color: #9a3412;
  font-size: 0.85rem;
  line-height: 1.4;
}

.selected-clip-details {
  margin-top: 0.75rem;
  padding: 0.75rem 1rem;
  background: rgba(100, 108, 255, 0.08);
  border: 1px solid rgba(100, 108, 255, 0.2);
  border-radius: 8px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.75rem 1.25rem;
}

.details-header {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  min-width: 0;
}

.details-label {
  font-size: 0.75rem;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: #888;
}

.filename {
  font-weight: 600;
  color: #213547;
  word-break: break-all;
}

.details-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem 1.5rem;
  margin: 0;
}

.detail {
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
}

.detail dt {
  font-size: 0.75rem;
  color: #888;
}

.detail dd {
  margin: 0;
  font-size: 1rem;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: #213547;
}

.clip-controls {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin-left: auto;
  padding: 0.25rem 0.75rem;
  background: rgba(100, 108, 255, 0.1);
  border-radius: 4px;
}

.checkbox-label {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  font-size: 0.9rem;
  cursor: pointer;
  color: #213547;
  user-select: none;
}

.checkbox-label.disabled {
  cursor: not-allowed;
  opacity: 0.6;
}

.checkbox-label input {
  cursor: pointer;
}

.checkbox-label.disabled input {
  cursor: not-allowed;
}

.ping-pong-hint {
  font-size: 0.75rem;
  color: #888;
  white-space: nowrap;
}

@media (max-width: 768px) {
  .playback-controls {
    justify-content: center;
  }

  .volume-control {
    margin-left: 0;
    width: 100%;
    justify-content: center;
  }
}

@media (prefers-color-scheme: dark) {
  .waveform-timeline {
    background: #1a1a1a;
  }

  .playback-controls {
    background: rgba(100, 108, 255, 0.1);
  }

  .time-display {
    color: #fff;
  }

  .timeline-info {
    border-top-color: #333;
  }

  .timeline-info p {
    color: #aaa;
  }

  .spacing-btn,
  .snap-control button {
    color: #fff;
    background: #1a1a1a;
  }

  .snap-control,
  .grid-note,
  .lyric-mark,
  .trim-row label {
    color: #aaa;
  }

  .section-block {
    color: #fff;
  }

  .beat-tick,
  .beat-tick.downbeat {
    background: rgba(255, 255, 255, 0.45);
  }

  .hold-warn {
    color: #fdba74;
  }

  .selected-clip-details {
    background: rgba(100, 108, 255, 0.12);
    border-color: rgba(100, 108, 255, 0.25);
  }

  .filename,
  .detail dd {
    color: #fff;
  }

  .details-label,
  .detail dt,
  .ping-pong-hint {
    color: #aaa;
  }

  .checkbox-label {
    color: #fff;
  }
}
</style>