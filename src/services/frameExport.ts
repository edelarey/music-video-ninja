import { lastFrameTime } from './frameGrid'

export { lastFrameTime }

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
}

/** Grab one decoded frame. `timeSeconds` is the last used source frame, not the looped timeline end. */
export function captureVideoFrame(file: File, timeSeconds: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video')
    const url = URL.createObjectURL(file)
    let settled = false
    const cleanup = () => {
      URL.revokeObjectURL(url)
      video.removeAttribute('src')
      video.load()
    }
    const fail = (message: string) => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error(message))
    }
    const finish = (blob: Blob | null) => {
      if (settled) return
      settled = true
      cleanup()
      if (!blob) fail('Could not encode the PNG.')
      else resolve(blob)
    }

    video.muted = true
    video.playsInline = true
    video.preload = 'auto'
    video.onerror = () => fail(`Could not read ${file.name}.`)
    video.onloadedmetadata = () => {
      const duration = Number.isFinite(video.duration) ? video.duration : 0
      const target = Math.min(Math.max(0, timeSeconds), Math.max(0, duration - 0.001))
      const draw = () => {
        const width = video.videoWidth || 1280
        const height = video.videoHeight || 720
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const context = canvas.getContext('2d')
        if (!context) {
          fail('Could not export a frame.')
          return
        }
        context.drawImage(video, 0, 0, width, height)
        canvas.toBlob((blob) => finish(blob), 'image/png')
      }
      video.addEventListener('seeked', draw, { once: true })
      if (Math.abs(video.currentTime - target) < 0.0001) draw()
      else video.currentTime = target
    }
    video.src = url
  })
}
