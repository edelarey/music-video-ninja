import { FFmpeg } from '@ffmpeg/ffmpeg'
import { toBlobURL } from '@ffmpeg/util'
import { buildTimelinePieces, centeredFadeSpans } from './frameGrid.ts'

const H264_ENCODE = ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23']
// Keep in sync with PING_PONG_MAX_SOURCE_SECONDS in the editor store
const PING_PONG_MAX_SOURCE_SECONDS = 15
// @ffmpeg/core-mt 0.12.x pre-creates 32 pthread workers and cannot grow that
// pool during exec(). Decoder, filter graph, and libx264 each size themselves
// from navigator.hardwareConcurrency. On 9+ cores those three pools together
// pass 32 and the encode deadlocks on the first frame: progress stays at 0%
// and exec() never rejects. Cap every stage so one scale stays inside the pool.
const WASM_ENCODE_THREADS = 4

function encodeThreadCount() {
  const cores = typeof navigator !== 'undefined' ? Number(navigator.hardwareConcurrency) : WASM_ENCODE_THREADS
  if (!Number.isFinite(cores) || cores < 1) return 1
  return Math.min(WASM_ENCODE_THREADS, Math.floor(cores))
}

function inputThreadArgs() {
  const n = String(encodeThreadCount())
  return ['-threads', n, '-filter_threads', n, '-filter_complex_threads', n]
}

function outputThreadArgs() {
  return ['-threads', String(encodeThreadCount())]
}
// Time-slice length for long-video HD upgrades (keeps WASM MEMFS bounded)
const UPGRADE_CHUNK_SECONDS = 20

function formatClock(seconds) {
  const s = Math.max(0, Number(seconds) || 0)
  const mins = Math.floor(s / 60)
  const secs = Math.floor(s % 60)
  return `${mins}:${String(secs).padStart(2, '0')}`
}

function clipLabel(clip, index) {
  const name = clip?.source?.file?.name || clip?.source?.name || 'untitled clip'
  const start = clip?.originalStart ?? clip?.start
  const end = clip?.originalEnd ?? clip?.end
  const range = Number.isFinite(start) && Number.isFinite(end)
    ? `, ${formatClock(start)}–${formatClock(end)}`
    : ''
  return `clip ${index + 1} (${name}${range})`
}

function isOomError(error) {
  if (error == null) return true
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  return /OOM|out of memory|Aborted|RuntimeError|Cannot enlarge memory/i.test(text)
}

function clipFailureError(clip, index, error, stage) {
  const label = clipLabel(clip, index)
  const oom = isOomError(error)
  if (stage === 'reverse') {
    return new Error(
      oom
        ? `Ran out of memory reversing ${label}. Turn off Ping-Pong Loop for that segment and render again.`
        : `Failed reversing ${label}. Turn off Ping-Pong Loop for that segment and render again.`
    )
  }
  if (clip?.loopMode === 'ping-pong' && oom) {
    return new Error(
      `Ran out of memory processing ${label}. Turn off Ping-Pong Loop for that segment and render again.`
    )
  }
  return new Error(
    oom
      ? `Ran out of memory processing ${label}.`
      : `Failed processing ${label}.`
  )
}

class FFmpegService {
  constructor() {
    this.ffmpeg = new FFmpeg()
    this.loaded = false
    this._mp3Duration = 0
    this._onProgress = null
  }

  attachListeners() {
    this.ffmpeg.on('log', (event) => {
      try {
        const message = event?.message
        if (typeof message !== 'string') return
        if (this._captureFrames && message.startsWith('frame=')) {
          const frameMatch = /frame=\s*(\d+)/.exec(message)
          if (frameMatch) {
            this._encodedFrames = Math.max(this._encodedFrames || 0, Number(frameMatch[1]))
          }
        }
        if (this._captureSize && message.includes('Video:')) {
          const sizeMatch = /(\d{2,5})x(\d{2,5})/.exec(message)
          if (sizeMatch) {
            this._seenWidth = Number(sizeMatch[1])
            this._seenHeight = Number(sizeMatch[2])
          }
        }
        if (!message.startsWith('frame=')) {
          console.log('[FFmpeg Log]', message)
        }
      } catch {
        // Logging must never fail an encode (wasm abort events can omit message)
      }
    })

    this.ffmpeg.on('progress', ({ time } = {}) => {
      if (!this._mp3Duration || this._mp3Duration <= 0) return
      if (typeof time !== 'number' || !Number.isFinite(time) || time < 0) return

      const timeInSeconds = time / 1000000
      // AV_NOPTS_VALUE shows up as ~9.22e12 seconds during reverse/copy
      if (timeInSeconds > this._mp3Duration * 2) return

      console.log(`[FFmpeg Progress] Time: ${timeInSeconds.toFixed(2)}s / ${this._mp3Duration.toFixed(2)}s`)
      if (this._onProgress) {
        const percent = Math.min(100, Math.round((timeInSeconds / this._mp3Duration) * 100))
        this._onProgress(percent)
      }
    })
  }

  destroyInstance() {
    try {
      this.ffmpeg.terminate()
    } catch {
      // Worker may already be dead after OOM
    }
    this.ffmpeg = new FFmpeg()
    this.loaded = false
    this._mp3Duration = 0
    this._onProgress = null
  }

  async load() {
    if (this.loaded) return

    this.ffmpeg = new FFmpeg()
    this.attachListeners()

    console.log('Loading FFmpeg with @ffmpeg/core-mt...')

    try {
      // Load the ESM core from same-origin /ffmpeg (copied from
      // @ffmpeg/core-mt/dist/esm). The @ffmpeg/ffmpeg class worker is
      // type=module, so it import()s core and needs `export default`.
      // Vite must not rewrite these files: a transformed module blob fed to
      // classic pthread workers throws "Cannot use import statement outside a module".
      const base = new URL(`${import.meta.env.BASE_URL}ffmpeg/`, self.location.origin).href
      await this.ffmpeg.load({
        coreURL: await toBlobURL(`${base}ffmpeg-core.js`, 'text/javascript'),
        wasmURL: await toBlobURL(`${base}ffmpeg-core.wasm`, 'application/wasm'),
        workerURL: await toBlobURL(`${base}ffmpeg-core.worker.js`, 'text/javascript'),
      })
      console.log('FFmpeg loaded successfully!')
    } catch (error) {
      console.error('Error loading FFmpeg:', error)
      this.destroyInstance()
      throw error
    }

    this.loaded = true
  }

  async deleteFile(fileName) {
    try {
      await this.ffmpeg.deleteFile(fileName)
    } catch {
      // File may not exist
    }
  }

  async deleteFiles(fileNames) {
    for (const fileName of fileNames) {
      if (fileName) await this.deleteFile(fileName)
    }
  }

  async processVideo(
    mp3File,
    clips,
    mp3Duration,
    onProgress,
    onStatusUpdate,
    options
  ) {
    // Shot-plan placement, source trim, hold-instead-of-loop, and crossfades.
    // The default auto-loop hard-concat path below is unchanged.
    if (options?.frameAccurate) {
      return this.processVideoOnGrid(mp3File, clips, mp3Duration, onProgress, onStatusUpdate, options)
    }
    this._onProgress = onProgress // Store the UI progress callback
    this._onStatusUpdate = onStatusUpdate // Store the status text callback
    this._mp3Duration = mp3Duration // Store the mp3 duration

    if (!this.ffmpeg || !this.loaded) {
      throw new Error('FFmpeg not loaded')
    }

    const filesToClean = new Set(['audio.mp3', 'filelist.txt', 'stitched.mp4', 'final_output.mp4']);

    try {
      // Write MP3 to FFmpeg filesystem
      if (onStatusUpdate) onStatusUpdate('Loading audio file...')
      const mp3Data = new Uint8Array(await mp3File.arrayBuffer())
      await this.ffmpeg.writeFile('audio.mp3', mp3Data)

      // Step 1: Process each clip (loop, mute, scale).
      // Encode each unique source once; tiling the same 10s clip along a
      // 6-minute song must not re-encode or reverse it on every placement.
      if (onStatusUpdate) onStatusUpdate('Processing video clips...')
      const encodedSources = new Set()
      for (let i = 0; i < clips.length; i++) {
        const clip = clips[i]
        if (!clip || !clip.source) continue

        const segmentDuration = clip.end - clip.start
        const usePingPong =
          clip.loopMode === 'ping-pong' &&
          Number(clip.source.duration) < PING_PONG_MAX_SOURCE_SECONDS
        const cacheKey = `${clip.sourceId || i}_${usePingPong ? 'pp' : 'rep'}`
        const sourceClipName = `source_${cacheKey}.mp4`
        const processedClipName = `processed_${cacheKey}.mp4`
        const reversedClipName = `processed_${cacheKey}_rev.mp4`
        const loopListName = `looplist_${i}.txt`
        const tempClipName = `temp_${i}.mp4`

        filesToClean.add(sourceClipName).add(processedClipName).add(loopListName).add(tempClipName)
        if (usePingPong) filesToClean.add(reversedClipName)

        try {
          if (!encodedSources.has(cacheKey)) {
            const clipData = new Uint8Array(await clip.source.file.arrayBuffer())
            await this.ffmpeg.writeFile(sourceClipName, clipData)

            if (onStatusUpdate) onStatusUpdate(`Pre-processing ${clipLabel(clip, i)}...`)
            await this.ffmpeg.exec([
              ...inputThreadArgs(),
              '-i', sourceClipName,
              '-an',
              '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
              ...H264_ENCODE,
              ...outputThreadArgs(),
              processedClipName
            ])
            await this.deleteFile(sourceClipName)

            if (usePingPong) {
              if (onStatusUpdate) onStatusUpdate(`Creating reverse loop for ${clipLabel(clip, i)}...`)
              try {
                await this.ffmpeg.exec([
                  ...inputThreadArgs(),
                  '-i', processedClipName,
                  '-vf', 'reverse',
                  '-an',
                  ...H264_ENCODE,
                  ...outputThreadArgs(),
                  reversedClipName
                ])
              } catch (error) {
                throw clipFailureError(clip, i, error, 'reverse')
              }
            }
            encodedSources.add(cacheKey)
          }

          if (onStatusUpdate) onStatusUpdate(`Looping ${clipLabel(clip, i)}...`)
          const clipDuration = clip.source.duration
          const loopCount = Math.max(1, Math.ceil(segmentDuration / clipDuration))
          let loopListContent = ''
          for (let j = 0; j < loopCount; j++) {
            if (usePingPong && j % 2 === 1) {
              loopListContent += `file '${reversedClipName}'\n`
            } else {
              loopListContent += `file '${processedClipName}'\n`
            }
          }
          await this.ffmpeg.writeFile(loopListName, new TextEncoder().encode(loopListContent))

          await this.ffmpeg.exec([
            '-f', 'concat',
            '-safe', '0',
            '-i', loopListName,
            '-t', segmentDuration.toString(),
            '-c', 'copy',
            tempClipName
          ])
          await this.deleteFile(loopListName)
        } catch (error) {
          if (error?.message?.includes('Turn off Ping-Pong Loop') || error?.message?.startsWith('Failed processing') || error?.message?.startsWith('Ran out of memory processing')) {
            throw error
          }
          throw clipFailureError(clip, i, error, 'process')
        }
      }

      await this.deleteFiles(
        [...encodedSources].flatMap((key) => [
          `source_${key}.mp4`,
          `processed_${key}.mp4`,
          `processed_${key}_rev.mp4`,
        ])
      )

      // One concat of the trimmed segments. Pairwise stitching recopied the
      // growing video on every clip and peaked at ~2× the final file in MEMFS.
      if (onStatusUpdate) onStatusUpdate('Stitching clips together...')
      const tempClips = []
      for (let i = 0; i < clips.length; i++) {
        if (clips[i] && clips[i].source) tempClips.push(`temp_${i}.mp4`)
      }
      if (tempClips.length === 0) {
        throw new Error('No valid video clips to stitch')
      }

      if (tempClips.length === 1) {
        await this.ffmpeg.exec(['-i', tempClips[0], '-c', 'copy', 'stitched.mp4'])
        await this.deleteFile(tempClips[0])
      } else {
        const listContent = tempClips.map((name) => `file '${name}'\n`).join('')
        await this.ffmpeg.writeFile('filelist.txt', new TextEncoder().encode(listContent))
        await this.ffmpeg.exec([
          '-f', 'concat',
          '-safe', '0',
          '-i', 'filelist.txt',
          '-c', 'copy',
          'stitched.mp4'
        ])
        await this.deleteFiles(tempClips)
      }

      // Step 3: Mux with MP3 audio
      if (onStatusUpdate) onStatusUpdate('Adding audio track...')
      await this.ffmpeg.exec([
        '-i', 'stitched.mp4',
        '-i', 'audio.mp3',
        '-map', '0:v:0',
        '-map', '1:a:0',
        '-c:v', 'copy',
        '-c:a', 'aac',
        '-b:a', '192k',
        '-shortest',
        '-movflags', '+faststart',
        'final_output.mp4'
      ])

      await this.deleteFiles(['stitched.mp4', 'audio.mp3', 'filelist.txt'])

      // Read final output
      if (onStatusUpdate) onStatusUpdate('Finalizing...')
      const data = await this.ffmpeg.readFile('final_output.mp4')

      if (onStatusUpdate) onStatusUpdate('Complete!')

      // Return as Blob
      return new Blob([data.buffer], { type: 'video/mp4' })
    } catch (error) {
      console.error('FFmpeg processing error:', error)
      this.destroyInstance()
      throw error
    } finally {
      this._mp3Duration = 0
      this._onProgress = null
      if (this.loaded) {
        if (onStatusUpdate) onStatusUpdate('Cleaning up virtual files...')
        await this.deleteFiles([...filesToClean])
        if (onStatusUpdate) onStatusUpdate('Cleanup complete.')
      }
    }
  }

  /**
   * Opt-in render: frame-accurate cuts, source in/out, hold instead of loop,
   * and a centered crossfade where a shot asked for one. Not used by the
   * default auto-loop export.
   */
  async processVideoOnGrid(mp3File, clips, mp3Duration, onProgress, onStatusUpdate, options = {}) {
    this._onProgress = onProgress
    this._onStatusUpdate = onStatusUpdate
    this._mp3Duration = mp3Duration
    const fps = Number(options.fps) > 0 ? Number(options.fps) : 24
    const timescale = ['-video_track_timescale', String(Math.round(fps * 1000))]
    const filesToClean = new Set(['audio.mp3', 'filelist.txt', 'stitched.mp4', 'final_output.mp4', 'black.raw', 'black_one.mp4'])

    const execCounted = async (args) => {
      this._encodedFrames = 0
      this._captureFrames = true
      try {
        await this.ffmpeg.exec(args)
        return this._encodedFrames || 0
      } finally {
        this._captureFrames = false
      }
    }

    const track = (name) => {
      if (name) filesToClean.add(name)
      return name
    }

    const writeText = async (name, text) => {
      track(name)
      await this.ffmpeg.writeFile(name, new TextEncoder().encode(text))
    }

    const concatCopy = async (names, out, frames) => {
      const listName = track(`${out}.txt`)
      await writeText(listName, names.map((name) => `file '${name}'\n`).join(''))
      const args = ['-f', 'concat', '-safe', '0', '-i', listName, '-an']
      if (frames > 0) args.push('-frames:v', String(frames))
      args.push('-c', 'copy', out)
      await this.ffmpeg.exec(args)
      track(out)
    }

    const encodeRange = async (file, start, end, out) => {
      const count = Math.max(1, end - start)
      track(out)
      await execCounted([
        ...inputThreadArgs(),
        '-i', file,
        '-vf', `trim=start_frame=${start}:end_frame=${end},setpts=PTS-STARTPTS,format=yuv420p`,
        '-frames:v', String(count),
        '-an',
        '-r', String(fps),
        ...H264_ENCODE,
        ...outputThreadArgs(),
        ...timescale,
        out,
      ])
    }

    try {
      if (!this.ffmpeg || !this.loaded) throw new Error('FFmpeg not loaded')
      const usable = (clips || []).filter((clip) => clip && clip.source && clip.source.file)
      if (usable.length === 0) throw new Error('No valid video clips to stitch')

      const totalFrames = Math.max(1, Math.round(Number(mp3Duration) * fps))
      const pieces = buildTimelinePieces(usable.map((clip) => ({
        start: Number(clip.start) || 0,
        end: Number(clip.end) || 0,
        sourceIn: Number(clip.sourceIn) || 0,
        sourceOut: clip.sourceOut == null ? null : Number(clip.sourceOut),
        sourceDuration: Number(clip.source.duration) || 0,
        loopMode: clip.loopMode === 'off' || clip.loopMode === 'ping-pong' ? clip.loopMode : 'repeat',
        transitionIn: clip.transitionIn === 'xfade' ? 'xfade' : 'cut',
      })), totalFrames, fps)

      const sized = usable.find((clip) => Number(clip.source.width) >= 2 && Number(clip.source.height) >= 2)
      const even = (value, fallback) => {
        const n = Math.round(Number(value))
        if (!Number.isFinite(n) || n < 2) return fallback
        return n - (n % 2)
      }
      const targetW = even(sized?.source?.width, 1280)
      const targetH = even(sized?.source?.height, 720)
      const conform = `scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2:color=black,fps=${fps},format=yuv420p`

      if (onStatusUpdate) onStatusUpdate('Loading audio file...')
      await this.ffmpeg.writeFile('audio.mp3', new Uint8Array(await mp3File.arrayBuffer()))

      if (onStatusUpdate) onStatusUpdate('Processing video clips...')
      const cache = new Map()
      for (let i = 0; i < usable.length; i++) {
        const clip = usable[i]
        const sourceId = clip.sourceId || `src-${i}`
        if (cache.has(sourceId)) continue
        const sourceName = track(`grid_in_${cache.size}.mp4`)
        const processedName = track(`grid_src_${cache.size}.mp4`)
        await this.ffmpeg.writeFile(sourceName, new Uint8Array(await clip.source.file.arrayBuffer()))
        if (onStatusUpdate) onStatusUpdate(`Pre-processing ${clipLabel(clip, i)}...`)
        const frames = await execCounted([
          ...inputThreadArgs(),
          '-i', sourceName,
          '-an',
          '-vf', conform,
          ...H264_ENCODE,
          ...outputThreadArgs(),
          ...timescale,
          processedName,
        ])
        await this.deleteFile(sourceName)
        cache.set(sourceId, {
          name: processedName,
          frames: frames > 0 ? frames : Math.max(1, Math.round((Number(clip.source.duration) || 0) * fps)),
        })
      }

      let blackReady = false
      const ensureBlack = async () => {
        if (blackReady) return
        const raw = new Uint8Array(targetW * targetH * 3)
        await this.ffmpeg.writeFile('black.raw', raw)
        await execCounted([
          '-f', 'rawvideo',
          '-pix_fmt', 'rgb24',
          '-s', `${targetW}x${targetH}`,
          '-r', String(fps),
          '-i', 'black.raw',
          '-frames:v', '1',
          '-vf', 'format=yuv420p',
          '-an',
          ...H264_ENCODE,
          ...outputThreadArgs(),
          ...timescale,
          'black_one.mp4',
        ])
        await this.deleteFile('black.raw')
        blackReady = true
      }

      const repeatFrame = async (file, frameIndex, count, out) => {
        const one = track(`${out}_one.mp4`)
        await encodeRange(file, frameIndex, frameIndex + 1, one)
        if (count <= 1) {
          await concatCopy([one], out, 1)
          return
        }
        await concatCopy(new Array(count).fill(one), out, count)
      }

      const segmentNames = []
      for (let i = 0; i < pieces.length; i++) {
        const piece = pieces[i]
        if (!piece || piece.frames <= 0) continue
        const outName = track(`grid_seg_${i}.mp4`)
        segmentNames.push(outName)
        if (piece.kind === 'gap') {
          if (onStatusUpdate) onStatusUpdate('Filling a gap...')
          await ensureBlack()
          await concatCopy(new Array(piece.frames).fill('black_one.mp4'), outName, piece.frames)
          continue
        }

        const clip = usable[piece.clipIndex]
        const cached = cache.get(clip?.sourceId || `src-${piece.clipIndex}`)
        const frames = piece.frames
        if (!clip || !cached) {
          await ensureBlack()
          await concatCopy(new Array(frames).fill('black_one.mp4'), outName, frames)
          continue
        }
        const inFrame = Math.max(0, Math.min(piece.inFrame, Math.max(0, cached.frames - 1)))
        const available = Math.max(0, Math.min(piece.availableFrames, cached.frames - inFrame))
        try {
          if (available <= 0) {
            await ensureBlack()
            await concatCopy(new Array(frames).fill('black_one.mp4'), outName, frames)
            continue
          }
          const needsLoop = piece.loopMode !== 'off' && available < frames
          if (!needsLoop) {
            const useFrames = Math.min(available, frames)
            const hold = frames - useFrames
            if (hold <= 0) {
              await encodeRange(cached.name, inFrame, inFrame + useFrames, outName)
            } else {
              if (onStatusUpdate) onStatusUpdate(`Holding the last frame of ${clipLabel(clip, piece.clipIndex)}...`)
              const body = track(`${outName}_body.mp4`)
              await encodeRange(cached.name, inFrame, inFrame + useFrames, body)
              const held = track(`${outName}_hold.mp4`)
              await repeatFrame(body, useFrames - 1, hold, held)
              await concatCopy([body, held], outName, frames)
            }
            continue
          }

          if (onStatusUpdate) onStatusUpdate(`Looping ${clipLabel(clip, piece.clipIndex)}...`)
          const unit = track(`${outName}_unit.mp4`)
          await encodeRange(cached.name, inFrame, inFrame + available, unit)
          let reversed = null
          const usePingPong = piece.loopMode === 'ping-pong' && (available / fps) < PING_PONG_MAX_SOURCE_SECONDS
          if (usePingPong) {
            reversed = track(`${outName}_rev.mp4`)
            if (onStatusUpdate) onStatusUpdate(`Creating reverse loop for ${clipLabel(clip, piece.clipIndex)}...`)
            try {
              await execCounted([
                ...inputThreadArgs(),
                '-i', unit,
                '-vf', 'reverse',
                '-an',
                ...H264_ENCODE,
                ...outputThreadArgs(),
                ...timescale,
                reversed,
              ])
            } catch (error) {
              throw clipFailureError(clip, piece.clipIndex, error, 'reverse')
            }
          }
          const steps = Math.max(1, Math.ceil(frames / available))
          const names = []
          for (let step = 0; step < steps; step++) {
            names.push(reversed && step % 2 === 1 ? reversed : unit)
          }
          await concatCopy(names, outName, frames)
        } catch (error) {
          if (error?.message?.includes('Turn off Ping-Pong Loop') || error?.message?.startsWith('Failed processing') || error?.message?.startsWith('Ran out of memory processing')) {
            throw error
          }
          throw clipFailureError(clip, piece.clipIndex ?? i, error, 'process')
        }
      }

      await this.deleteFiles([...cache.values()].map((entry) => entry.name))

      if (onStatusUpdate) onStatusUpdate('Stitching clips together...')
      const stitch = []
      let current = { file: segmentNames[0], frames: pieces[0]?.frames || 0 }
      for (let i = 1; i < segmentNames.length; i++) {
        const nextFrames = pieces[i]?.frames || 0
        const plan = centeredFadeSpans(current.frames, nextFrames, pieces[i]?.fadeInFrames || 0)
        if (!plan) {
          stitch.push(current.file)
          current = { file: segmentNames[i], frames: nextFrames }
          continue
        }
        if (onStatusUpdate) onStatusUpdate('Crossfading a section join...')
        const id = `grid_fade_${i}`
        const prefix = track(`${id}_pre.mp4`)
        await encodeRange(current.file, 0, plan.prefix, prefix)
        const tail = track(`${id}_tail.mp4`)
        await encodeRange(current.file, current.frames - plan.half, current.frames, tail)
        const tailHold = track(`${id}_thold.mp4`)
        await repeatFrame(tail, plan.half - 1, plan.half, tailHold)
        const left = track(`${id}_left.mp4`)
        await concatCopy([tail, tailHold], left, plan.fade)

        const head = track(`${id}_head.mp4`)
        await encodeRange(segmentNames[i], 0, plan.half, head)
        const headHold = track(`${id}_hhold.mp4`)
        await repeatFrame(head, 0, plan.half, headHold)
        const right = track(`${id}_right.mp4`)
        await concatCopy([headHold, head], right, plan.fade)

        const faded = track(`${id}_xf.mp4`)
        const duration = (plan.fade / fps).toFixed(5)
        await execCounted([
          ...inputThreadArgs(),
          '-i', left,
          '-i', right,
          '-filter_complex', `xfade=transition=fade:duration=${duration}:offset=0`,
          '-frames:v', String(plan.fade),
          '-an',
          '-r', String(fps),
          ...H264_ENCODE,
          ...outputThreadArgs(),
          ...timescale,
          faded,
        ])
        const suffix = track(`${id}_suf.mp4`)
        await encodeRange(segmentNames[i], plan.half, nextFrames, suffix)
        stitch.push(prefix, faded)
        current = { file: suffix, frames: plan.suffix }
      }
      if (current?.file) stitch.push(current.file)

      const produced = stitch.filter(Boolean)
      if (produced.length === 0) throw new Error('No valid video clips to stitch')
      if (produced.length === 1) {
        await this.ffmpeg.exec(['-i', produced[0], '-c', 'copy', 'stitched.mp4'])
      } else {
        await writeText('filelist.txt', produced.map((name) => `file '${name}'\n`).join(''))
        await this.ffmpeg.exec([
          '-f', 'concat', '-safe', '0', '-i', 'filelist.txt', '-c', 'copy', 'stitched.mp4',
        ])
      }
      await this.deleteFiles(produced)

      if (onStatusUpdate) onStatusUpdate('Adding audio track...')
      await this.ffmpeg.exec([
        '-i', 'stitched.mp4',
        '-i', 'audio.mp3',
        '-map', '0:v:0',
        '-map', '1:a:0',
        '-c:v', 'copy',
        '-c:a', 'aac',
        '-b:a', '192k',
        '-shortest',
        '-movflags', '+faststart',
        'final_output.mp4',
      ])
      await this.deleteFiles(['stitched.mp4', 'audio.mp3', 'filelist.txt'])

      if (onStatusUpdate) onStatusUpdate('Finalizing...')
      const data = await this.ffmpeg.readFile('final_output.mp4')
      if (onStatusUpdate) onStatusUpdate('Complete!')
      return new Blob([data.buffer], { type: 'video/mp4' })
    } catch (error) {
      console.error('FFmpeg processing error:', error)
      this.destroyInstance()
      throw error
    } finally {
      this._captureFrames = false
      this._mp3Duration = 0
      this._onProgress = null
      if (this.loaded) {
        if (onStatusUpdate) onStatusUpdate('Cleaning up virtual files...')
        await this.deleteFiles([...filesToClean])
        if (onStatusUpdate) onStatusUpdate('Cleanup complete.')
      }
    }
  }

  isLoaded() {
    return this.loaded
  }

  /**
   * Combine multiple video clips into a single video with a specific resolution.
   * @param {Array} clips - Array of { id, sourceId, source: { file, duration, name } }
   * @param {Object} resolution - { width, height } target resolution
   * @param {number} totalDuration - Total duration of all clips combined
   * @param {Function} onProgress - Progress callback (percentage)
   * @param {Function} onStatusUpdate - Status text callback
   * @returns {Promise<Blob>} - Combined video as a Blob
   */
  async combineVideos(
    clips,
    resolution,
    totalDuration,
    onProgress,
    onStatusUpdate
  ) {
    // For combineVideos, we'll track progress manually based on clip processing stages
    // Don't set this._mp3Duration as the FFmpeg progress events would give incorrect readings
    
    if (!this.ffmpeg || !this.loaded) {
      throw new Error('FFmpeg not loaded')
    }

    const filesToClean = new Set(['filelist.txt', 'final_output.mp4'])
    const validClips = clips.filter(c => c && c.source)
    const totalSteps = validClips.length + 2 // encoding each clip + concat + finalize
    let completedSteps = 0

    // Custom progress handler for combineVideos to support sub-step progress
    const reportOverallProgress = (subStepPercent = 0) => {
      if (onProgress) {
        const currentStepProgress = subStepPercent / 100
        const totalProgress = ((completedSteps + currentStepProgress) / totalSteps) * 100
        onProgress(Math.min(100, Math.round(totalProgress)))
      }
    }

    try {
      const { width, height } = resolution

      // Step 1: Process each clip (scale to target resolution with letterboxing)
      if (onStatusUpdate) onStatusUpdate('Processing video clips...')
      reportOverallProgress()
      
      for (let i = 0; i < clips.length; i++) {
        const clip = clips[i]
        if (!clip || !clip.source) continue

        const sourceClipName = `source_clip_${i}.mp4`
        const processedClipName = `processed_clip_${i}.mp4`
        const videoTemp = `temp_v_${i}.mp4`
        const audioTemp = `temp_a_${i}.m4a`

        filesToClean.add(sourceClipName)
        filesToClean.add(processedClipName)
        filesToClean.add(videoTemp)
        filesToClean.add(audioTemp)

        // Write original clip to filesystem
        if (onStatusUpdate) onStatusUpdate(`Loading clip ${i + 1}/${validClips.length}: ${clip.source.name}`)
        const clipData = new Uint8Array(await clip.source.file.arrayBuffer())
        await this.ffmpeg.writeFile(sourceClipName, clipData)

        // Re-encode with scaling (Separate Video and Audio passes to avoid WASM hanging)
        if (onStatusUpdate) onStatusUpdate(`Processing clip ${i + 1}/${validClips.length}: ${clip.source.name}`)
        
        // Scaling and Padding Filter
        const scaleFilter = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,format=yuv420p`
        
        console.log(`[FFmpeg Combiner] Starting processing of ${sourceClipName}`)
        
        // Setup clip-specific progress tracking
        this._mp3Duration = clip.source.duration
        this._onProgress = (percent) => reportOverallProgress(percent)

        // Pass 1: Video Only (Resize/Pad) - Isolated to prevent hanging
        if (onStatusUpdate) onStatusUpdate(`Encoding Video ${i + 1}/${validClips.length}...`)
        await this.ffmpeg.exec([
          ...inputThreadArgs(),
          '-i', sourceClipName,
          '-vf', scaleFilter,
          '-an', // No Audio
          '-c:v', 'libx264',
          '-preset', 'ultrafast',
          '-crf', '23',
          ...outputThreadArgs(),
          videoTemp
        ])

        // Pass 2: Mux with Audio
        // We attempt to mux the new video with the ORIGINAL audio directly.
        // This avoids intermediate extraction files - we map the audio stream from the source file.
        if (onStatusUpdate) onStatusUpdate(`Muxing clip ${i + 1}/${validClips.length}...`)
        
        let muxSuccess = false
        try {
          // Attempt 1: Mux with audio directly from the source file
          // We stream copy the video we just created, and transcode the audio from the source
          const res = await this.ffmpeg.exec([
            '-i', videoTemp,        // Input 0: processed video (no audio)
            '-i', sourceClipName,   // Input 1: original source (likely has audio)
            '-map', '0:v:0',        // Use video from Input 0
            '-map', '1:a:0',        // Use first audio stream from Input 1
            '-c:v', 'copy',         // Copy video stream (fast)
            '-c:a', 'aac',          // Encode audio to AAC
            '-b:a', '192k',         // Good quality bitrate
            '-ac', '2',             // Force Stereo
            '-ar', '44100',         // Force 44.1kHz
            '-shortest',            // Stop when the shortest stream ends (usually video)
            processedClipName
          ])
          
          if (res === 0) muxSuccess = true
        } catch (e) {
          console.warn(`[FFmpeg Combiner] Mux with source audio failed (possibly no audio track in source).`, e)
        }

        if (!muxSuccess) {
          console.log(`[FFmpeg Combiner] Fallback: Generating silence for ${sourceClipName}`)
          if (onStatusUpdate) onStatusUpdate(`Adding silent audio ${i + 1}/${validClips.length}...`)
          
          // Attempt 2: Mux with generated silence if the source had no audio
          await this.ffmpeg.exec([
             '-i', videoTemp,
             '-f', 'lavfi',
             '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
             '-map', '0:v:0',
             '-map', '1:a:0',
             '-c:v', 'copy',
             '-c:a', 'aac',
             '-b:a', '192k',
             '-shortest',
             processedClipName
          ])
        }
        
        console.log(`[FFmpeg Combiner] Finished processing ${processedClipName}`)
        
        completedSteps++
        reportOverallProgress()
      }

      // Step 2: Create concat file list
      if (onStatusUpdate) onStatusUpdate('Preparing to combine clips...')
      let fileListContent = ''
      for (let i = 0; i < clips.length; i++) {
        if (clips[i] && clips[i].source) {
          fileListContent += `file 'processed_clip_${i}.mp4'\n`
        }
      }
      await this.ffmpeg.writeFile('filelist.txt', new TextEncoder().encode(fileListContent))

      // Step 3: Concatenate all clips
      if (onStatusUpdate) onStatusUpdate('Combining clips...')
      await this.ffmpeg.exec([
        '-f', 'concat',
        '-safe', '0',
        '-i', 'filelist.txt',
        '-c', 'copy',
        '-movflags', '+faststart',
        'final_output.mp4'
      ])
      
      completedSteps++
      reportOverallProgress(100)

      // Read final output
      if (onStatusUpdate) onStatusUpdate('Finalizing...')
      const data = await this.ffmpeg.readFile('final_output.mp4')

      completedSteps++
      reportOverallProgress(100)
      
      if (onStatusUpdate) onStatusUpdate('Complete!')

      // Return as Blob
      return new Blob([data.buffer], { type: 'video/mp4' })
    } catch (error) {
      console.error('FFmpeg combineVideos error:', error)
      throw error
    } finally {
      // --- Guaranteed Cleanup ---
      if (onStatusUpdate) onStatusUpdate('Cleaning up virtual files...')
      for (const fileName of filesToClean) {
        try {
          await this.ffmpeg.deleteFile(fileName)
        } catch (e) {
          // Ignore errors for files that might not have been created
        }
      }
      if (onStatusUpdate) onStatusUpdate('Cleanup complete.')
    }
  }

  /**
   * Scale a single video to a target resolution (upscale or downscale).
   * Letterboxes/pillarboxes to 16:9 and preserves audio when present.
   * @param {File} file - Source video file
   * @param {number} duration - Source duration in seconds
   * @param {{ width: number, height: number }} resolution - Target resolution
   * @param {Function} onProgress - Progress callback (percentage)
   * @param {Function} onStatusUpdate - Status text callback
   * @returns {Promise<Blob>} - Scaled video as a Blob
   */
  async scaleVideo(file, duration, resolution, onProgress, onStatusUpdate) {
    if (!this.ffmpeg || !this.loaded) {
      throw new Error('FFmpeg not loaded')
    }

    const { width, height } = resolution
    const sourceName = 'scale_source.mp4'
    const videoTemp = 'scale_video.mp4'
    const outputName = 'scale_output.mp4'
    const filesToClean = new Set([sourceName, videoTemp, outputName])

    try {
      if (onStatusUpdate) onStatusUpdate('Loading video...')
      const data = new Uint8Array(await file.arrayBuffer())
      await this.ffmpeg.writeFile(sourceName, data)

      const scaleFilter = `scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,format=yuv420p`

      this._mp3Duration = duration
      this._onProgress = onProgress

      if (onStatusUpdate) onStatusUpdate('Scaling video...')
      await this.ffmpeg.exec([
        ...inputThreadArgs(),
        '-i', sourceName,
        '-vf', scaleFilter,
        '-an',
        '-c:v', 'libx264',
        '-preset', 'ultrafast',
        '-crf', '23',
        ...outputThreadArgs(),
        videoTemp
      ])

      if (onStatusUpdate) onStatusUpdate('Muxing audio...')

      let muxSuccess = false
      try {
        const res = await this.ffmpeg.exec([
          ...inputThreadArgs(),
          '-i', videoTemp,
          '-i', sourceName,
          '-map', '0:v:0',
          '-map', '1:a:0',
          '-c:v', 'copy',
          '-c:a', 'aac',
          '-b:a', '192k',
          '-ac', '2',
          '-ar', '44100',
          '-shortest',
          '-movflags', '+faststart',
          ...outputThreadArgs(),
          outputName
        ])
        if (res === 0) muxSuccess = true
      } catch (e) {
        console.warn('[FFmpeg Scaler] Mux with source audio failed (possibly no audio track).', e)
      }

      if (!muxSuccess) {
        if (onStatusUpdate) onStatusUpdate('Adding silent audio...')
        await this.ffmpeg.exec([
          ...inputThreadArgs(),
          '-i', videoTemp,
          '-f', 'lavfi',
          '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
          '-map', '0:v:0',
          '-map', '1:a:0',
          '-c:v', 'copy',
          '-c:a', 'aac',
          '-b:a', '192k',
          '-shortest',
          '-movflags', '+faststart',
          ...outputThreadArgs(),
          outputName
        ])
      }

      if (onStatusUpdate) onStatusUpdate('Finalizing...')
      const output = await this.ffmpeg.readFile(outputName)
      if (onProgress) onProgress(100)
      if (onStatusUpdate) onStatusUpdate('Complete!')

      return new Blob([output.buffer], { type: 'video/mp4' })
    } catch (error) {
      console.error('FFmpeg scaleVideo error:', error)
      throw error
    } finally {
      this._mp3Duration = 0
      this._onProgress = null
      if (onStatusUpdate) onStatusUpdate('Cleaning up virtual files...')
      for (const fileName of filesToClean) {
        try {
          await this.ffmpeg.deleteFile(fileName)
        } catch (e) {
          // Ignore missing files
        }
      }
    }
  }

  /**
   * Convert a WAV file to a high-quality MP3.
   * Matches: ffmpeg -i input.wav -map_metadata -1 -c:a libmp3lame -b:a 320k -ar 44100 -ac 2 output.mp3
   * Source tags, including a WAV comment, are not copied into the MP3.
   * @param {File} file - Source WAV file
   * @param {number} duration - Source duration in seconds
   * @param {Function} onProgress - Progress callback (percentage)
   * @param {Function} onStatusUpdate - Status text callback
   * @returns {Promise<Blob>} - MP3 as a Blob
   */
  async convertWavToMp3(file, duration, onProgress, onStatusUpdate) {
    if (!this.ffmpeg || !this.loaded) {
      throw new Error('FFmpeg not loaded')
    }

    const sourceName = 'convert_source.wav'
    const outputName = 'convert_output.mp3'
    const filesToClean = new Set([sourceName, outputName])

    try {
      if (onStatusUpdate) onStatusUpdate('Loading WAV...')
      const data = new Uint8Array(await file.arrayBuffer())
      await this.ffmpeg.writeFile(sourceName, data)

      this._mp3Duration = duration
      this._onProgress = onProgress

      if (onStatusUpdate) onStatusUpdate('Encoding MP3 (320 kbps)...')
      const result = await this.ffmpeg.exec([
        '-i', sourceName,
        '-map_metadata', '-1',
        '-map_metadata:s:a', '-1',
        '-c:a', 'libmp3lame',
        '-b:a', '320k',
        '-ar', '44100',
        '-ac', '2',
        outputName
      ])

      if (typeof result === 'number' && result !== 0) {
        throw new Error('FFmpeg MP3 encode failed')
      }

      if (onStatusUpdate) onStatusUpdate('Finalizing...')
      const output = await this.ffmpeg.readFile(outputName)
      if (onProgress) onProgress(100)
      if (onStatusUpdate) onStatusUpdate('Complete!')

      return new Blob([output.buffer], { type: 'audio/mpeg' })
    } catch (error) {
      console.error('FFmpeg convertWavToMp3 error:', error)
      throw error
    } finally {
      this._mp3Duration = 0
      this._onProgress = null
      if (onStatusUpdate) onStatusUpdate('Cleaning up virtual files...')
      for (const fileName of filesToClean) {
        try {
          await this.ffmpeg.deleteFile(fileName)
        } catch (e) {
          // Ignore missing files
        }
      }
    }
  }

  /**
   * Upgrade a single long video to a target resolution while preserving the soundtrack.
   * Video is encoded in time slices so WASM memory stays bounded; audio is stream-copied
   * from the source (AAC 320k only if copy is not possible). Differs from scaleVideo,
   * which is aimed at many short clips and re-encodes audio to 192k AAC.
   * @param {File} file
   * @param {number} duration
   * @param {{ width: number, height: number }} resolution
   * @param {Function} onProgress
   * @param {Function} onStatusUpdate
   * @returns {Promise<{ blob: Blob, audioPreserved: boolean }>}
   */
  async upgradeVideo(file, duration, resolution, onProgress, onStatusUpdate) {
    if (!this.ffmpeg || !this.loaded) {
      throw new Error('FFmpeg not loaded')
    }

    const { width, height } = resolution
    const sourceName = 'upgrade_source.mp4'
    const audioName = 'upgrade_audio.mp4'
    const listName = 'upgrade_filelist.txt'
    const stitchedName = 'upgrade_stitched.mp4'
    const outputName = 'upgrade_output.mp4'
    const filesToClean = new Set([sourceName, audioName, listName, stitchedName, outputName])
    const report = (percent) => {
      if (onProgress) onProgress(Math.min(100, Math.max(0, Math.round(percent))))
    }

    try {
      if (onStatusUpdate) onStatusUpdate('Loading video...')
      report(2)
      const data = new Uint8Array(await file.arrayBuffer())
      await this.ffmpeg.writeFile(sourceName, data)

      const scaleFilter = `scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,format=yuv420p`

      if (onStatusUpdate) onStatusUpdate('Extracting soundtrack...')
      report(6)
      let audioPreserved = false
      try {
        const copyRes = await this.ffmpeg.exec([
          '-i', sourceName,
          '-vn',
          '-map', '0:a:0',
          '-c:a', 'copy',
          audioName
        ])
        if (copyRes === 0) {
          audioPreserved = true
          if (onStatusUpdate) onStatusUpdate('Soundtrack extracted (original copy)')
        }
      } catch (e) {
        console.warn('[FFmpeg Upgrade] Audio stream copy failed.', e)
      }

      if (!audioPreserved) {
        await this.deleteFile(audioName)
        try {
          const encRes = await this.ffmpeg.exec([
            '-i', sourceName,
            '-vn',
            '-map', '0:a:0',
            '-c:a', 'aac',
            '-b:a', '320k',
            '-ar', '44100',
            '-ac', '2',
            audioName
          ])
          if (encRes === 0) {
            audioPreserved = true
            if (onStatusUpdate) onStatusUpdate('Soundtrack extracted (AAC 320k)')
          }
        } catch (e) {
          console.warn('[FFmpeg Upgrade] Audio re-encode failed (source may have no track).', e)
        }
      }

      if (!audioPreserved && onStatusUpdate) {
        onStatusUpdate('No soundtrack found — upgrading video only')
      }

      const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 0
      if (safeDuration <= 0) {
        throw new Error('Could not determine video duration')
      }

      const chunkCount = Math.max(1, Math.ceil(safeDuration / UPGRADE_CHUNK_SECONDS))
      let currentStitch = null

      for (let i = 0; i < chunkCount; i++) {
        const start = i * UPGRADE_CHUNK_SECONDS
        const remaining = safeDuration - start
        if (remaining <= 0.05) break

        const chunkDur = Math.min(UPGRADE_CHUNK_SECONDS, remaining)
        const chunkName = `upgrade_chunk_${i}.mp4`
        filesToClean.add(chunkName)

        this._mp3Duration = chunkDur
        this._onProgress = (percent) => {
          report(8 + ((i + percent / 100) / chunkCount) * 78)
        }

        if (onStatusUpdate) onStatusUpdate(`Scaling video (${i + 1}/${chunkCount})...`)
        const scaleRes = await this.ffmpeg.exec([
          ...inputThreadArgs(),
          '-ss', start.toFixed(3),
          '-t', chunkDur.toFixed(3),
          '-i', sourceName,
          '-an',
          '-vf', scaleFilter,
          ...H264_ENCODE,
          ...outputThreadArgs(),
          chunkName
        ])
        if (typeof scaleRes === 'number' && scaleRes !== 0) {
          throw new Error(`Video scale failed on segment ${i + 1}/${chunkCount}`)
        }

        if (!currentStitch) {
          currentStitch = chunkName
        } else {
          const isLast = start + chunkDur >= safeDuration - 0.05
          const outName = isLast ? stitchedName : `upgrade_stitch_${i}.mp4`
          filesToClean.add(outName)
          const listContent = `file '${currentStitch}'\nfile '${chunkName}'\n`
          await this.ffmpeg.writeFile(listName, new TextEncoder().encode(listContent))
          const concatRes = await this.ffmpeg.exec([
            '-f', 'concat',
            '-safe', '0',
            '-i', listName,
            '-c', 'copy',
            outName
          ])
          if (typeof concatRes === 'number' && concatRes !== 0) {
            throw new Error('Failed combining upgraded segments')
          }
          await this.deleteFiles([currentStitch, chunkName])
          currentStitch = outName
        }
      }

      if (!currentStitch) {
        throw new Error('No video was produced')
      }

      if (currentStitch !== stitchedName) {
        await this.ffmpeg.exec(['-i', currentStitch, '-c', 'copy', stitchedName])
        await this.deleteFile(currentStitch)
        currentStitch = stitchedName
      }

      // Source is no longer needed; drop it before mux so MEMFS can hold the output
      await this.deleteFile(sourceName)
      filesToClean.delete(sourceName)
      report(90)

      if (audioPreserved) {
        if (onStatusUpdate) onStatusUpdate('Muxing original soundtrack...')
        let muxed = false
        try {
          const copyMux = await this.ffmpeg.exec([
            '-i', stitchedName,
            '-i', audioName,
            '-map', '0:v:0',
            '-map', '1:a:0',
            '-c:v', 'copy',
            '-c:a', 'copy',
            '-movflags', '+faststart',
            outputName
          ])
          if (copyMux === 0) muxed = true
        } catch (e) {
          console.warn('[FFmpeg Upgrade] Stream-copy mux failed, re-encoding audio.', e)
        }

        if (!muxed) {
          await this.deleteFile(outputName)
          const aacMux = await this.ffmpeg.exec([
            '-i', stitchedName,
            '-i', audioName,
            '-map', '0:v:0',
            '-map', '1:a:0',
            '-c:v', 'copy',
            '-c:a', 'aac',
            '-b:a', '320k',
            '-ar', '44100',
            '-ac', '2',
            '-movflags', '+faststart',
            outputName
          ])
          if (typeof aacMux === 'number' && aacMux !== 0) {
            throw new Error('Failed muxing soundtrack onto upgraded video')
          }
        }
      } else {
        if (onStatusUpdate) onStatusUpdate('Finalizing video (no soundtrack)...')
        const copyRes = await this.ffmpeg.exec([
          '-i', stitchedName,
          '-c', 'copy',
          '-movflags', '+faststart',
          outputName
        ])
        if (typeof copyRes === 'number' && copyRes !== 0) {
          throw new Error('Failed writing upgraded video')
        }
      }

      if (onStatusUpdate) onStatusUpdate('Finalizing...')
      const output = await this.ffmpeg.readFile(outputName)
      report(100)
      if (onStatusUpdate) onStatusUpdate(audioPreserved ? 'Complete — soundtrack preserved' : 'Complete')

      return {
        blob: new Blob([output.buffer], { type: 'video/mp4' }),
        audioPreserved
      }
    } catch (error) {
      console.error('FFmpeg upgradeVideo error:', error)
      this.destroyInstance()
      throw error
    } finally {
      this._mp3Duration = 0
      this._onProgress = null
      if (this.loaded) {
        if (onStatusUpdate) onStatusUpdate('Cleaning up virtual files...')
        await this.deleteFiles([...filesToClean])
      }
    }
  }
}

export const ffmpegService = new FFmpegService()