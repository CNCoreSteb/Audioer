import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { mediaFormatOf } from '../shared/media'

/**
 * `media://local/<encodeURIComponent(absolutePath)>` serves local audio/video files to the renderer
 * with HTTP Range support, so <video>/<audio> can seek without loading the whole file.
 * Only formats in the media registry (shared/media.ts) are served, with the MIME type declared there.
 */
export const MEDIA_SCHEME = 'media'


export function parseRange(header: string | null, size: number): { start: number; end: number } | null {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return null
  const [, rawStart, rawEnd] = match
  let start: number
  let end: number
  if (rawStart === '' && rawEnd === '') return null
  if (rawStart === '') {
    // suffix range: last N bytes
    start = Math.max(0, size - Number(rawEnd))
    end = size - 1
  } else {
    start = Number(rawStart)
    end = rawEnd === '' ? size - 1 : Math.min(Number(rawEnd), size - 1)
  }
  if (start > end || start >= size) return null
  return { start, end }
}

export async function handleMediaRequest(request: Request): Promise<Response> {
  let filePath: string
  try {
    filePath = decodeURIComponent(new URL(request.url).pathname.slice(1))
  } catch {
    return new Response('Bad request', { status: 400 })
  }

  const format = mediaFormatOf(filePath)
  if (!format) return new Response('Forbidden', { status: 403 })

  let size: number
  try {
    const info = await stat(filePath)
    if (!info.isFile()) return new Response('Not found', { status: 404 })
    size = info.size
  } catch {
    return new Response('Not found', { status: 404 })
  }

  const headers = new Headers({
    'Content-Type': format.mime ?? 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    // Renderer is served from file:// (or the dev server); allow it to fetch() media for waveform decoding
    'Access-Control-Allow-Origin': '*'
  })

  const rangeHeader = request.headers.get('Range')
  const range = parseRange(rangeHeader, size)
  if (rangeHeader && !range) {
    headers.set('Content-Range', `bytes */${size}`)
    return new Response(null, { status: 416, headers })
  }

  const { start, end } = range ?? { start: 0, end: size - 1 }
  headers.set('Content-Length', String(end - start + 1))
  if (range) headers.set('Content-Range', `bytes ${start}-${end}/${size}`)

  const stream = Readable.toWeb(createReadStream(filePath, { start, end })) as ReadableStream
  return new Response(stream, { status: range ? 206 : 200, headers })
}
