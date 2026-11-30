import { deriveDownbeats } from './beatDetect'
import {
  DEFAULT_FPS,
  normalizeFps,
  quantizeTime,
  type TransitionIn,
} from './frameGrid'

export type Continuity = 'new' | 'chain' | 'reanchor' | 'extend'

export class ShotPlanError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ShotPlanError'
  }
}

export interface ShotSection {
  id: string
  start: number
  end: number
  label: string
  energy?: string
  lyricIn?: string
}

export interface ShotLyric {
  start: number
  end?: number
  text: string
  sectionId?: string
}

export interface ShotSeed {
  sectionId: string
  still: string
  note?: string
}

export interface DirectorLock {
  status: 'locked' | 'unlocked'
  lockedAt: string | null
  stylesBySection: Record<string, string>
  seeds: ShotSeed[]
}

export interface ShotPlanShot {
  id: string
  start: number
  end: number
  bars: number | null
  sectionId: string | null
  paintStyle: string | null
  continuity: Continuity | null
  chainFrom: string | null
  transitionIn: TransitionIn
  startFrame: string | null
  lastFrame: string | null
  motion: string | null
  /** Optional filename, not part of the required schema. Matches an uploaded clip. */
  source: string | null
}

export interface ShotPlanAudio {
  file: string | null
  duration: number | null
  tempoBpm: number | null
  timeSignature: [number, number]
  firstDownbeat: number
  fps: number
  beats: number[]
  downbeats: number[]
  sections: ShotSection[]
  lyrics: ShotLyric[]
}

export interface ShotPlan {
  version: 1
  song: string
  audio: ShotPlanAudio
  directorLock: DirectorLock
  shots: ShotPlanShot[]
}

export interface ChainMapShot {
  id: string
  start: number
  end: number
  continuity: Continuity | null
  transition_in: TransitionIn
  section_id: string | null
  paint_style: string | null
  chain_from: string | null
  last_frame_png: string
  source: string | null
}

export interface ChainMapLink {
  from: string
  to: string
  last_frame: string
  continuity: Continuity
  transition_in: TransitionIn
  section_id: string | null
  paint_style: string | null
}

export interface ChainMap {
  version: 1
  song: string
  fps: number
  tempo_bpm: number | null
  first_downbeat: number | null
  director_lock: 'locked' | 'unlocked' | null
  links: ChainMapLink[]
  shots: ChainMapShot[]
}

const CONTINUITY = new Set<Continuity>(['new', 'chain', 'reanchor', 'extend'])
const TRANSITIONS = new Set<TransitionIn>(['cut', 'xfade', 'match'])

export function parseShotPlan(input: unknown): ShotPlan {
  const root = asRecord(input, 'shot plan')
  if (root.version !== 1) {
    throw new ShotPlanError('Shot plan version must be 1.')
  }

  const audioIn = root.audio == null ? {} : asRecord(root.audio, 'audio')
  const fps = audioIn.fps == null ? DEFAULT_FPS : positiveNumber(audioIn.fps, 'audio.fps')
  const timeSignature = parseTimeSignature(audioIn.time_signature)
  const beats = parseTimes(audioIn.beats, 'audio.beats')
  let downbeats = parseTimes(audioIn.downbeats, 'audio.downbeats')
  const firstDownbeat = audioIn.first_downbeat == null
    ? (downbeats[0] ?? beats[0] ?? 0)
    : finiteNumber(audioIn.first_downbeat, 'audio.first_downbeat')
  if (downbeats.length === 0 && beats.length > 0) {
    downbeats = deriveDownbeats(beats, timeSignature[0], firstDownbeat)
  }

  const sections = parseSections(audioIn.sections)
  const lyrics = collectLyrics(audioIn, root, sections)
  const shots = parseShots(root.shots, fps)

  return {
    version: 1,
    song: typeof root.song === 'string' && root.song.trim() ? root.song.trim() : 'untitled',
    audio: {
      file: optionalString(audioIn.file),
      duration: audioIn.duration == null ? null : finiteNumber(audioIn.duration, 'audio.duration'),
      tempoBpm: audioIn.tempo_bpm == null ? null : finiteNumber(audioIn.tempo_bpm, 'audio.tempo_bpm'),
      timeSignature,
      firstDownbeat,
      fps: normalizeFps(fps),
      beats,
      downbeats,
      sections,
      lyrics,
    },
    directorLock: parseLock(root.director_lock),
    shots,
  }
}

export function shotPngName(shotId: string | null | undefined, index: number): string {
  const fallback = `clip_${String(index + 1).padStart(2, '0')}`
  const raw = (shotId && shotId.trim()) || fallback
  const safe = raw.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 80)
  const base = safe || fallback
  return base.toLowerCase().endsWith('.png') ? base : `${base}.png`
}

export function regionLabel(input: {
  shotId: string | null
  paintStyle: string | null
  continuity: string | null
  transitionIn: string
  fileName?: string | null
  hold: boolean
  unassigned: boolean
}): string {
  const parts: string[] = []
  if (input.shotId) parts.push(input.shotId)
  if (input.paintStyle) parts.push(input.paintStyle)
  if (input.continuity) parts.push(input.continuity)
  if (input.transitionIn === 'xfade') parts.push('xfade')
  else if (input.transitionIn === 'match') parts.push('match')
  if (input.hold) parts.push('hold')
  if (input.unassigned) parts.push('no clip')
  if (!input.shotId && input.fileName) parts.push(input.fileName)
  if (parts.length === 0) parts.push(input.fileName || 'clip')
  return parts.join(' · ')
}

export interface ChainClip {
  shotId: string | null
  start: number
  end: number
  continuity: Continuity | null
  chainFrom: string | null
  transitionIn: TransitionIn
  sectionId: string | null
  paintStyle: string | null
  sourceName: string | null
}

export function buildChainMap(input: {
  song: string
  fps: number
  tempoBpm: number | null
  firstDownbeat: number | null
  directorLock: 'locked' | 'unlocked' | null
  clips: readonly ChainClip[]
}): ChainMap {
  const ordered = input.clips
    .map((clip, index) => ({ clip, index }))
    .sort((a, b) => a.clip.start - b.clip.start || a.index - b.index)

  const shots: ChainMapShot[] = ordered.map(({ clip, index }) => ({
    id: clip.shotId || `clip_${String(index + 1).padStart(2, '0')}`,
    start: clip.start,
    end: clip.end,
    continuity: clip.continuity,
    transition_in: clip.transitionIn,
    section_id: clip.sectionId,
    paint_style: clip.paintStyle,
    chain_from: clip.chainFrom,
    last_frame_png: shotPngName(clip.shotId, index),
    source: clip.sourceName,
  }))

  const byId = new Map(shots.map((shot) => [shot.id, shot]))
  const links: ChainMapLink[] = []
  shots.forEach((shot, index) => {
    const wantsChain = shot.continuity === 'chain' || (shot.chain_from != null && shot.chain_from !== '')
    if (!wantsChain) return
    const previous = index > 0 ? shots[index - 1] : undefined
    const fromId = shot.chain_from || previous?.id || null
    if (!fromId) return
    const fromShot = byId.get(fromId)
    links.push({
      from: fromId,
      to: shot.id,
      last_frame: fromShot?.last_frame_png ?? shotPngName(fromId, 0),
      continuity: 'chain',
      transition_in: shot.transition_in,
      section_id: shot.section_id,
      paint_style: shot.paint_style,
    })
  })

  return {
    version: 1,
    song: input.song,
    fps: normalizeFps(input.fps),
    tempo_bpm: input.tempoBpm,
    first_downbeat: input.firstDownbeat,
    director_lock: input.directorLock,
    links,
    shots,
  }
}

function parseShots(value: unknown, fps: number): ShotPlanShot[] {
  if (value == null) return []
  if (!Array.isArray(value)) throw new ShotPlanError('shots must be an array.')
  const seen = new Set<string>()
  return value.map((item, index) => {
    const shot = asRecord(item, `shots[${index}]`)
    const id = requiredString(shot.id, `shots[${index}].id`)
    if (seen.has(id)) throw new ShotPlanError(`Duplicate shot id "${id}".`)
    seen.add(id)
    const start = finiteNumber(shot.start, `shots[${index}].start`)
    const end = finiteNumber(shot.end, `shots[${index}].end`)
    if (end <= start) throw new ShotPlanError(`shots[${index}] ends before it starts.`)
    const continuity = shot.continuity == null || shot.continuity === ''
      ? null
      : parseContinuity(shot.continuity, `shots[${index}].continuity`)
    return {
      id,
      start: quantizeTime(start, fps),
      end: quantizeTime(end, fps),
      bars: shot.bars == null ? null : finiteNumber(shot.bars, `shots[${index}].bars`),
      sectionId: optionalString(shot.section_id),
      paintStyle: optionalString(shot.paint_style),
      continuity,
      chainFrom: shot.chain_from == null ? null : optionalString(shot.chain_from),
      transitionIn: shot.transition_in == null
        ? 'cut'
        : parseTransition(shot.transition_in, `shots[${index}].transition_in`),
      startFrame: optionalString(shot.start_frame),
      lastFrame: optionalString(shot.last_frame),
      motion: optionalString(shot.motion),
      source: optionalString(shot.source) ?? optionalString(shot.clip),
    }
  })
}

function parseSections(value: unknown): ShotSection[] {
  if (value == null) return []
  if (!Array.isArray(value)) throw new ShotPlanError('audio.sections must be an array.')
  return value.map((item, index) => {
    const section = asRecord(item, `audio.sections[${index}]`)
    const start = finiteNumber(section.start, `audio.sections[${index}].start`)
    const end = finiteNumber(section.end, `audio.sections[${index}].end`)
    if (end <= start) throw new ShotPlanError(`audio.sections[${index}] ends before it starts.`)
    return {
      id: requiredString(section.id, `audio.sections[${index}].id`),
      start,
      end,
      label: optionalString(section.label) ?? requiredString(section.id, `audio.sections[${index}].id`),
      energy: optionalString(section.energy) ?? undefined,
      lyricIn: optionalString(section.lyric_in) ?? undefined,
    }
  })
}

function collectLyrics(
  audio: Record<string, unknown>,
  root: Record<string, unknown>,
  sections: readonly ShotSection[]
): ShotLyric[] {
  const lyrics: ShotLyric[] = []
  const push = (lyric: ShotLyric) => {
    const duplicate = lyrics.some((item) => item.start === lyric.start && item.text === lyric.text)
    if (!duplicate) lyrics.push(lyric)
  }
  for (const section of sections) {
    if (section.lyricIn) {
      push({
        start: section.start,
        end: section.end,
        text: section.lyricIn,
        sectionId: section.id,
      })
    }
  }
  parseLyricArray(audio.lyrics, 'audio.lyrics').forEach(push)
  parseLyricArray(root.lyrics, 'lyrics').forEach(push)
  lyrics.sort((a, b) => a.start - b.start)
  return lyrics
}

function parseLyricArray(value: unknown, field: string): ShotLyric[] {
  if (value == null) return []
  if (!Array.isArray(value)) throw new ShotPlanError(`${field} must be an array.`)
  return value.map((item, index) => {
    const lyric = asRecord(item, `${field}[${index}]`)
    const text = requiredString(lyric.text ?? lyric.line, `${field}[${index}].text`)
    const start = finiteNumber(lyric.start ?? lyric.time, `${field}[${index}].start`)
    const end = lyric.end == null ? undefined : finiteNumber(lyric.end, `${field}[${index}].end`)
    return {
      start,
      end,
      text,
      sectionId: optionalString(lyric.section_id) ?? undefined,
    }
  })
}

function parseLock(value: unknown): DirectorLock {
  if (value == null) {
    return { status: 'unlocked', lockedAt: null, stylesBySection: {}, seeds: [] }
  }
  const lock = asRecord(value, 'director_lock')
  const status = lock.status === 'locked' ? 'locked' : 'unlocked'
  const styles: Record<string, string> = {}
  if (lock.styles_by_section != null) {
    const record = asRecord(lock.styles_by_section, 'director_lock.styles_by_section')
    for (const [key, style] of Object.entries(record)) {
      if (typeof style === 'string' && style.trim()) styles[key] = style.trim()
    }
  }
  const seeds: ShotSeed[] = []
  if (lock.seeds != null) {
    if (!Array.isArray(lock.seeds)) throw new ShotPlanError('director_lock.seeds must be an array.')
    lock.seeds.forEach((item, index) => {
      const seed = asRecord(item, `director_lock.seeds[${index}]`)
      seeds.push({
        sectionId: requiredString(seed.section_id, `director_lock.seeds[${index}].section_id`),
        still: requiredString(seed.still, `director_lock.seeds[${index}].still`),
        note: optionalString(seed.note) ?? undefined,
      })
    })
  }
  return {
    status,
    lockedAt: optionalString(lock.locked_at),
    stylesBySection: styles,
    seeds,
  }
}

function parseTimeSignature(value: unknown): [number, number] {
  if (value == null) return [4, 4]
  if (!Array.isArray(value) || value.length < 2) {
    throw new ShotPlanError('audio.time_signature must be [beats, beat unit].')
  }
  const beats = finiteNumber(value[0], 'audio.time_signature[0]')
  const unit = finiteNumber(value[1], 'audio.time_signature[1]')
  if (beats < 1 || unit < 1) throw new ShotPlanError('audio.time_signature must be positive.')
  return [Math.round(beats), Math.round(unit)]
}

function parseTimes(value: unknown, field: string): number[] {
  if (value == null) return []
  if (!Array.isArray(value)) throw new ShotPlanError(`${field} must be an array of seconds.`)
  const times = value.map((item, index) => finiteNumber(item, `${field}[${index}]`))
  times.sort((a, b) => a - b)
  const unique: number[] = []
  for (const time of times) {
    if (time < 0) continue
    const previous = unique[unique.length - 1]
    if (previous != null && Math.abs(previous - time) < 1e-4) continue
    unique.push(time)
  }
  return unique
}

function parseContinuity(value: unknown, field: string): Continuity {
  if (typeof value === 'string' && CONTINUITY.has(value as Continuity)) return value as Continuity
  throw new ShotPlanError(`${field} must be new, chain, reanchor, or extend.`)
}

function parseTransition(value: unknown, field: string): TransitionIn {
  if (typeof value === 'string' && TRANSITIONS.has(value as TransitionIn)) return value as TransitionIn
  throw new ShotPlanError(`${field} must be cut, xfade, or match.`)
}

function asRecord(value: unknown, field: string): Record<string, unknown> {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ShotPlanError(`${field} must be an object.`)
  }
  return value as Record<string, unknown>
}

function finiteNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ShotPlanError(`${field} must be a number.`)
  }
  return value
}

function positiveNumber(value: unknown, field: string): number {
  const number = finiteNumber(value, field)
  if (number <= 0) throw new ShotPlanError(`${field} must be greater than 0.`)
  return number
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ShotPlanError(`${field} must be a non-empty string.`)
  }
  return value.trim()
}

function optionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}
