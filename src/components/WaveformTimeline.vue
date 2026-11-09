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
      
      <div ref="waveformRef" class="waveform"></div>
      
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
        </div>
      </div>

      <div v-if="selectedClip?.source" class="selected-clip-details">
        <div class="details-header">
          <span class="details-label">Selected clip</span>
          <span class="filename">{{ selectedClip.source.file.name }}</span>
        </div>
        <dl class="details-grid">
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
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, watch, onBeforeUnmount, computed } from 'vue'
import WaveSurfer from 'wavesurfer.js'
import RegionsPlugin from 'wavesurfer.js/dist/plugins/regions.js'
import { useEditorStore, sourceSupportsPingPong, PING_PONG_MAX_SOURCE_SECONDS } from '../stores/editor'

const store = useEditorStore()
const waveformRef = ref<HTMLDivElement | null>(null)
let wavesurfer: WaveSurfer | null = null
let regionsPlugin: RegionsPlugin | null = null

const isPlaying = ref(false)
const currentTime = ref(0)
const volume = ref(80)
const isDragOver = ref(false)
const selectedRegionId = ref<string | null>(null)

const selectedClip = computed(() => {
  if (!selectedRegionId.value) return null
  return store.clipsWithSource.find(c => c.id === selectedRegionId.value)
})

const pingPongAllowed = computed(() =>
  sourceSupportsPingPong(selectedClip.value?.source?.duration)
)

const updateLoopMode = (isPingPong: boolean) => {
  if (!selectedRegionId.value) return
  if (isPingPong && !pingPongAllowed.value) return
  store.updateClip(selectedRegionId.value, {
    loopMode: isPingPong ? 'ping-pong' : 'repeat'
  })
}

watch(selectedClip, (clip) => {
  if (clip?.loopMode === 'ping-pong' && !sourceSupportsPingPong(clip.source?.duration)) {
    store.updateClip(clip.id, { loopMode: 'repeat' })
  }
})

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
    if (store.mp3File && Number.isFinite(decoded) && decoded > 0) {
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
      store.updateClipPosition(region.id, region.start, region.end)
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
  store.clipsWithSource.forEach(clip => {
    if (clip.source) {
      regionsPlugin?.addRegion({
        id: clip.id,
        start: clip.start,
        end: clip.end,
        color: clip.source.color + '40',
        drag: true,
        resize: true,
        content: clip.source.file.name,
      })
    }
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

  .spacing-btn {
    color: #fff;
    background: #1a1a1a;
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