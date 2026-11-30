/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { buildChainMap, parseShotPlan, regionLabel, ShotPlanError, shotPngName } from './shotPlan'

const sample = JSON.parse(
  readFileSync(new URL('../../public/samples/shot-plan.v1.json', import.meta.url), 'utf8')
) as unknown

describe('shot plan', () => {
  it('imports the sample plan onto a 24 fps grid', () => {
    const plan = parseShotPlan(sample)
    expect(plan.version).toBe(1)
    expect(plan.song).toBe('River at 120')
    expect(plan.audio.fps).toBe(24)
    expect(plan.audio.tempoBpm).toBe(120)
    expect(plan.audio.downbeats[0]).toBe(0)
    expect(plan.audio.downbeats[1]).toBe(2)
    expect(plan.shots).toHaveLength(4)
    expect(plan.shots[0]).toMatchObject({
      id: 'shot_01',
      start: 0,
      end: 8,
      sectionId: 'verse_1',
      paintStyle: 'Moon Jade',
      continuity: 'new',
      transitionIn: 'cut',
    })
    expect(plan.shots[2]?.transitionIn).toBe('xfade')
    expect(plan.shots[2]?.continuity).toBe('reanchor')
    expect(plan.directorLock.status).toBe('unlocked')
    expect(plan.audio.sections.map((section) => section.label)).toEqual(['verse', 'chorus'])
    expect(plan.audio.lyrics.map((lyric) => lyric.text)).toContain('wide river, moonlight')
    expect(plan.audio.lyrics.some((lyric) => lyric.text === 'moon on the water')).toBe(true)
  })

  it('rejects a plan that is not version 1', () => {
    expect(() => parseShotPlan({ version: 2, shots: [] })).toThrow(ShotPlanError)
    expect(() => parseShotPlan({
      version: 1,
      shots: [{ id: 'a', start: 1, end: 2, transition_in: 'dip' }],
    })).toThrow(/transition_in/)
  })

  it('names last-frame files after the shot id and maps chains', () => {
    expect(shotPngName('shot_01', 0)).toBe('shot_01.png')
    expect(shotPngName('verse 1/take', 3)).toBe('verse_1_take.png')
    const plan = parseShotPlan(sample)
    const map = buildChainMap({
      song: plan.song,
      fps: plan.audio.fps,
      tempoBpm: plan.audio.tempoBpm,
      firstDownbeat: plan.audio.firstDownbeat,
      directorLock: plan.directorLock.status,
      clips: plan.shots.map((shot) => ({
        shotId: shot.id,
        start: shot.start,
        end: shot.end,
        continuity: shot.continuity,
        chainFrom: shot.chainFrom,
        transitionIn: shot.transitionIn,
        sectionId: shot.sectionId,
        paintStyle: shot.paintStyle,
        sourceName: null,
      })),
    })
    expect(map.links).toEqual([
      expect.objectContaining({ from: 'shot_01', to: 'shot_02', last_frame: 'shot_01.png', transition_in: 'cut' }),
      expect.objectContaining({ from: 'shot_03', to: 'shot_04', last_frame: 'shot_03.png', transition_in: 'cut' }),
    ])
    expect(map.shots[0]?.last_frame_png).toBe('shot_01.png')
  })

  it('labels regions with the shot, style, and continuity', () => {
    expect(regionLabel({
      shotId: 'shot_03',
      paintStyle: 'River Glass',
      continuity: 'reanchor',
      transitionIn: 'xfade',
      hold: false,
      unassigned: true,
    })).toBe('shot_03 · River Glass · reanchor · xfade · no clip')
  })
})
