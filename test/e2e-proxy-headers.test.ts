import type { IncomingMessage } from 'node:http'
import { request } from 'node:http'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { setup, url } from '@nuxt/test-utils/e2e'
import { serve } from 'srvx'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { postEvent } from './post-event'

const upstreamHeaders: Headers[] = []
const upstreamBodies: string[] = []

// A stand-in for Plausible, so what the proxy passes on is observable.
const upstream = serve({
  hostname: '127.0.0.1',
  port: 0,
  silent: true,
  async fetch(request) {
    upstreamHeaders.push(request.headers)
    upstreamBodies.push(await request.text())
    // Compressed, so a proxy that relays the encoding headers of a body `fetch` has already decoded fails to answer.
    return new Response(gzipSync('ok'), {
      status: 202,
      headers: { 'content-encoding': 'gzip' },
    })
  },
})

await upstream.ready()

describe('event proxy', async () => {
  await setup({
    server: true,
    rootDir: join(import.meta.dirname, 'fixture'),
    nuxtConfig: {
      plausible: {
        proxy: true,
        apiHost: upstream.url,
      },
    },
  })

  beforeEach(() => {
    upstreamHeaders.length = 0
    upstreamBodies.length = 0
  })

  afterAll(async () => {
    await upstream.close()
  })

  it('withholds cookie', async () => {
    await postEvent({ cookie: 'session=secret' })

    expect(upstreamHeaders).toHaveLength(1)
    expect(upstreamHeaders[0]!.get('cookie')).toBeNull()
  })

  it('withholds authorization', async () => {
    await postEvent({ authorization: 'Bearer secret' })

    expect(upstreamHeaders[0]!.get('authorization')).toBeNull()
  })

  it('forwards user-agent', async () => {
    await postEvent({ 'user-agent': 'Mozilla/5.0 (Macintosh)' })

    expect(upstreamHeaders[0]!.get('user-agent')).toBe('Mozilla/5.0 (Macintosh)')
  })

  it('forwards content-type', async () => {
    await postEvent({ 'content-type': 'text/plain' })

    expect(upstreamHeaders[0]!.get('content-type')).toBe('text/plain')
  })

  it('adds x-forwarded-for from the connection when the request carries none', async () => {
    await postEvent()

    expect(upstreamHeaders[0]!.get('x-forwarded-for')).toMatch(/(?:^|:)(?:127\.0\.0\.1|1)$/)
  })

  it('takes the first entry of an inbound x-forwarded-for', async () => {
    await postEvent({ 'x-forwarded-for': '203.0.113.7, 10.0.0.1' })

    expect(upstreamHeaders[0]!.get('x-forwarded-for')).toBe('203.0.113.7')
  })

  it('forwards the event body', async () => {
    const response = await postEvent()

    expect(response.status).toBe(202)
    expect(JSON.parse(upstreamBodies[0]!)).toMatchObject({ n: 'pageview', d: 'example.com' })
  })

  it('relays the upstream response decoded', async () => {
    const response = await postEvent()

    expect(await response.text()).toBe('ok')
  })

  it('answers 413 for a body over 8 KB and forwards nothing', async () => {
    const response = await postEvent(
      {},
      JSON.stringify({
        n: 'pageview',
        p: 'x'.repeat(9 * 1024),
      }),
    )

    expect(response.status).toBe(413)
    expect(upstreamBodies).toHaveLength(0)
  })

  it('answers 413 and closes the connection for a chunked body over 8 KB before the body ends', async () => {
    const response = await new Promise<IncomingMessage | undefined>((resolve, reject) => {
      const client = request(url('/_plausible/api/event'), { method: 'POST' })
      const fallback = setTimeout(() => {
        resolve(undefined)
        client.destroy()
      }, 2000)
      client.on('error', reject)
      client.on('response', (response) => {
        clearTimeout(fallback)
        resolve(response)
        client.destroy()
      })
      // The body never ends, so only a handler that stops reading at the limit answers.
      client.write('x'.repeat(9 * 1024))
    })

    expect(response?.statusCode).toBe(413)
    expect(response?.headers.connection).toBe('close')
  })
})
