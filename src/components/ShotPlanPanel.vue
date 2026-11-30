<template>
  <div class="shot-plan">
    <div class="plan-heading">
      <h2>Shot plan</h2>
      <span class="optional">optional</span>
    </div>
    <p class="lede">
      Drop clips on the waveform and render as usual — that path still loop-fills and hard-cuts.
      A shot plan is an extra: it lays bar-length regions on a beat grid, names last-frame exports, and can crossfade a join you marked.
    </p>

    <div class="plan-actions">
      <button type="button" class="primary" @click="pickPlan">Import shot plan</button>
      <button type="button" class="secondary" @click="loadSample">Load sample plan</button>
      <button type="button" class="secondary" :disabled="!store.hasMP3 || detecting" @click="detectBeats">
        {{ detecting ? 'Listening…' : 'Detect beats' }}
      </button>
      <input ref="fileInput" type="file" accept="application/json,.json" hidden @change="onPlanFile">
    </div>

    <p v-if="store.shotPlan" class="summary">
      <strong>{{ store.shotPlan.song }}</strong>
      · {{ store.clips.length }} regions
      · {{ store.fps }} fps
      <span v-if="store.tempoBpm"> · {{ store.tempoBpm }} BPM</span>
    </p>
    <p v-if="store.shotPlan && store.shotPlan.directorLock.status !== 'locked'" class="lock-warn">
      Director lock is unlocked. Paint styles and seeds in this plan are not final. The grid and regions still load.
    </p>
    <p v-else-if="store.shotPlan" class="lock-ok">Director lock is signed.</p>
    <p v-else-if="store.beatSource === 'detected' && store.tempoBpm" class="summary">
      Detected about {{ store.tempoBpm }} BPM. Snapping stays off until you turn it on.
    </p>

    <div v-if="store.shotPlan || store.hasAssignedClips" class="plan-actions">
      <button
        v-if="store.shotPlan && store.videoSources.length > 0"
        type="button"
        class="secondary"
        @click="store.assignSourcesInOrder()"
      >
        Assign clips in order
      </button>
      <button type="button" class="secondary" :disabled="exporting || !store.hasAssignedClips" @click="exportFrames">
        {{ exporting ? 'Exporting…' : 'Export last frames' }}
      </button>
      <button type="button" class="secondary" :disabled="!store.hasClips" @click="downloadChainMap">
        Download chain map
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { useEditorStore } from '../stores/editor'
import { detectBeatGrid } from '../services/beatDetect'
import { lastFrameTime } from '../services/frameGrid'
import { captureVideoFrame, downloadBlob } from '../services/frameExport'
import { buildChainMap, parseShotPlan, ShotPlanError, shotPngName } from '../services/shotPlan'

const store = useEditorStore()
const fileInput = ref<HTMLInputElement | null>(null)
const detecting = ref(false)
const exporting = ref(false)

const pickPlan = () => fileInput.value?.click()

const confirmReplace = () => {
  if (store.clips.length === 0) return true
  return confirm('Replace the regions on the timeline with this shot plan?')
}

const onPlanFile = async (event: Event) => {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  try {
    const plan = parseShotPlan(JSON.parse(await file.text()))
    if (!confirmReplace()) return
    store.importShotPlan(plan)
  } catch (error) {
    const message = error instanceof ShotPlanError || error instanceof Error
      ? error.message
      : 'Could not read that shot plan.'
    alert(message)
  }
}

const loadSample = async () => {
  try {
    const response = await fetch(`${import.meta.env.BASE_URL}samples/shot-plan.v1.json`)
    if (!response.ok) throw new Error('The sample shot plan could not be loaded.')
    const plan = parseShotPlan(await response.json())
    if (!confirmReplace()) return
    store.importShotPlan(plan)
  } catch (error) {
    alert(error instanceof Error ? error.message : 'Could not load the sample plan.')
  }
}

const detectBeats = async () => {
  const file = store.mp3File
  if (!file) return
  if (store.beatSource === 'plan') {
    const ok = confirm('Replace the shot plan beat grid with an in-browser detection? Regions stay put, and snapping is left as you set it.')
    if (!ok) return
  }
  detecting.value = true
  await new Promise((resolve) => setTimeout(resolve, 20))
  try {
    const context = new AudioContext()
    try {
      const audio = await context.decodeAudioData(await file.arrayBuffer())
      const samples = new Float32Array(audio.length)
      const channels = audio.numberOfChannels
      for (let channel = 0; channel < channels; channel++) {
        const data = audio.getChannelData(channel)
        for (let i = 0; i < audio.length; i++) {
          samples[i] = (samples[i] ?? 0) + (data[i] ?? 0) / channels
        }
      }
      const grid = detectBeatGrid(samples, audio.sampleRate, {
        timeSignature: store.timeSignature,
      })
      if (grid.beats.length < 2) {
        alert('No beat was detected in that file. You can still place regions by hand.')
        return
      }
      store.setDetectedGrid(grid)
    } finally {
      await context.close()
    }
  } catch (error) {
    alert(error instanceof Error ? error.message : 'Could not read the audio for beat detection.')
  } finally {
    detecting.value = false
  }
}

const exportFrames = async () => {
  const clips = store.clipsWithSource
  const assigned = clips.filter((clip) => clip.source)
  if (assigned.length === 0) return
  exporting.value = true
  try {
    for (let index = 0; index < clips.length; index++) {
      const clip = clips[index]
      if (!clip?.source) continue
      const time = lastFrameTime(clip.source.duration, clip.sourceIn, clip.sourceOut, store.fps)
      const blob = await captureVideoFrame(clip.source.file, time)
      downloadBlob(blob, shotPngName(clip.shotId, index))
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  } catch (error) {
    alert(error instanceof Error ? error.message : 'Could not export a last frame.')
  } finally {
    exporting.value = false
  }
}

const downloadChainMap = () => {
  const map = buildChainMap({
    song: store.shotPlan?.song || store.mp3File?.name || 'untitled',
    fps: store.fps,
    tempoBpm: store.tempoBpm,
    firstDownbeat: store.beatSource === 'none' ? null : store.firstDownbeat,
    directorLock: store.shotPlan?.directorLock.status ?? null,
    clips: store.clips.map((clip) => ({
      shotId: clip.shotId,
      start: clip.start,
      end: clip.end,
      continuity: clip.continuity,
      chainFrom: clip.chainFrom,
      transitionIn: clip.transitionIn,
      sectionId: clip.sectionId,
      paintStyle: clip.paintStyle,
      sourceName: store.videoSources.find((source) => source.sourceId === clip.sourceId)?.file.name ?? null,
    })),
  })
  const safe = (store.shotPlan?.song || 'chain-map').replace(/[^a-zA-Z0-9._-]+/g, '_')
  downloadBlob(new Blob([JSON.stringify(map, null, 2)], { type: 'application/json' }), `${safe}-chain-map.json`)
}
</script>

<style scoped>
.shot-plan {
  background: white;
  border-radius: 12px;
  padding: 1.5rem;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.1);
}

.plan-heading {
  display: flex;
  align-items: baseline;
  gap: 0.6rem;
}

.plan-heading h2 {
  margin: 0;
  color: #213547;
  font-size: 1.3rem;
}

.optional {
  font-size: 0.75rem;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: #888;
}

.lede,
.summary {
  margin: 0.75rem 0 0;
  color: #666;
  line-height: 1.5;
}

.plan-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-top: 0.9rem;
}

.primary,
.secondary {
  padding: 0.45rem 0.8rem;
  border-radius: 8px;
  font-weight: 650;
  cursor: pointer;
}

.primary {
  color: white;
  background: #646cff;
  border: none;
}

.secondary {
  color: #213547;
  background: white;
  border: 1px solid #646cff;
}

.primary:disabled,
.secondary:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.lock-warn,
.lock-ok {
  margin: 0.6rem 0 0;
  font-size: 0.9rem;
}

.lock-warn {
  color: #9a3412;
}

.lock-ok {
  color: #0f766e;
}

@media (prefers-color-scheme: dark) {
  .shot-plan {
    background: #1a1a1a;
  }

  .plan-heading h2,
  .secondary {
    color: #fff;
  }

  .lede,
  .summary,
  .optional {
    color: #aaa;
  }

  .secondary {
    background: #1a1a1a;
  }

  .lock-warn {
    color: #fdba74;
  }
}
</style>
