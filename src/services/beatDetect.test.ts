import { describe, expect, it } from 'vitest'
import { deriveDownbeats, detectBeatGrid } from './beatDetect'

function clicks(sampleRate: number, duration: number, bpm: number, pickup = 0): Float32Array {
  const samples = new Float32Array(Math.floor(sampleRate * duration))
  const interval = 60 / bpm
  const burst = Math.floor(sampleRate * 0.02)
  let index = 0
  for (let time = pickup; time < duration - 0.05; time += interval) {
    const start = Math.floor(time * sampleRate)
    const downbeat = index % 4 === 0
    const amp = downbeat ? 1 : 0.4
    for (let k = 0; k < burst && start + k < samples.length; k++) {
      const env = 1 - k / burst
      samples[start + k] = amp * Math.sin((2 * Math.PI * 880 * k) / sampleRate) * env
    }
    index += 1
  }
  return samples
}

describe('beat detection', () => {
  it('finds tempo, beats, and downbeats on a click track', () => {
    const grid = detectBeatGrid(clicks(8000, 16, 120), 8000, { timeSignature: [4, 4] })
    expect(grid.tempoBpm).toBeGreaterThan(117)
    expect(grid.tempoBpm).toBeLessThan(123)
    expect(grid.beats.length).toBeGreaterThan(28)
    expect(grid.downbeats[0] ?? 1).toBeLessThan(0.08)
    expect(grid.downbeats[1] ?? 0).toBeGreaterThan(1.9)
    expect(grid.downbeats[1] ?? 0).toBeLessThan(2.12)
    expect(grid.timeSignature).toEqual([4, 4])
  })

  it('places the first downbeat after a pickup', () => {
    const grid = detectBeatGrid(clicks(8000, 16, 120, 0.2), 8000)
    expect(grid.firstDownbeat).toBeGreaterThan(0.12)
    expect(grid.firstDownbeat).toBeLessThan(0.3)
    expect(grid.beats[0] ?? 0).toBeGreaterThan(0.12)
  })

  it('returns an empty grid for silence', () => {
    const grid = detectBeatGrid(new Float32Array(8000), 8000)
    expect(grid.beats).toEqual([])
    expect(grid.tempoBpm).toBe(0)
  })

  it('derives downbeats when a plan only has beats', () => {
    const beats = [0.5, 1, 1.5, 2, 2.5, 3]
    expect(deriveDownbeats(beats, 4, 0.5)).toEqual([0.5, 2.5])
  })
})
