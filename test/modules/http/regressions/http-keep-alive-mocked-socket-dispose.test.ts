// @vitest-environment node
import http from 'node:http'
import net from 'node:net'
import { AsyncLocalStorage } from 'node:async_hooks'
import { once } from 'node:events'
import { setTimeout } from 'node:timers/promises'
import { text } from 'node:stream/consumers'
import diagnosticsChannel from 'node:diagnostics_channel'
import { Agent, fetch } from 'undici'
import { createTestHttpServer } from '@epic-web/test-server/http'
import { HttpRequestInterceptor } from '#/src/interceptors/http'
import { toWebResponse } from '#/test/helpers'

const interceptor = new HttpRequestInterceptor()

afterEach(() => {
  interceptor.removeAllListeners()
  interceptor.dispose()
})

type PoolStats = Extract<Agent['stats'][string], { free: number }>

function getConnectionStats(
  agent: Agent,
  origin: string
): PoolStats | undefined {
  const stats = agent.stats[origin]
  return stats && 'free' in stats ? stats : undefined
}

it('destroys the idle mocked keep-alive connections when disposed', async () => {
  interceptor.apply()
  interceptor.on('request', ({ controller }) => {
    controller.respondWith(
      new Response('mocked', {
        headers: { 'content-length': '6' },
      })
    )
  })

  const agent = new Agent()
  onTestFinished(() => agent.close())

  const response = await fetch('http://localhost/resource', {
    dispatcher: agent,
  })
  await expect(response.text()).resolves.toBe('mocked')
  await expect
    .poll(() => getConnectionStats(agent, 'http://localhost')?.free, {
      message: 'the agent keeps the mocked connection alive',
    })
    .toBe(1)

  interceptor.dispose()

  await expect
    .poll(() => getConnectionStats(agent, 'http://localhost')?.connected ?? 0, {
      message: 'the mocked connection is closed',
    })
    .toBe(0)
})

it.each(['http', 'https'])(
  'handles a %s request dispatched right after re-applying in its own async context',
  async (protocol) => {
    const asyncContext = new AsyncLocalStorage<string>()
    const url = `${protocol}://localhost/resource`

    interceptor.apply()
    interceptor.on('request', ({ controller }) => {
      controller.respondWith(
        new Response('mocked', {
          headers: { 'content-length': '6' },
        })
      )
    })

    const agent = new Agent()
    onTestFinished(() => agent.close())

    await asyncContext.run('first', async () => {
      const response = await fetch(url, { dispatcher: agent })
      await expect(response.text()).resolves.toBe('mocked')
    })
    await expect
      .poll(() => getConnectionStats(agent, new URL(url).origin)?.free, {
        message: 'the agent keeps the mocked connection alive',
      })
      .toBe(1)

    asyncContext.run('dispose', () => {
      interceptor.dispose()
      interceptor.apply()
    })

    const requestListener = vi.fn<(context: string | undefined) => void>()
    interceptor.on('request', ({ controller }) => {
      requestListener(asyncContext.getStore())
      controller.respondWith(
        new Response('mocked', {
          headers: { 'content-length': '6' },
        })
      )
    })

    /**
     * @note Dispatch the request synchronously after the dispose,
     * before the client had a chance to learn that its idle
     * connection is gone.
     */
    const response = await asyncContext.run('second', () => {
      return fetch(url, { dispatcher: agent })
    })
    await expect(response.text()).resolves.toBe('mocked')

    expect(requestListener).toHaveBeenCalledExactlyOnceWith('second')
  }
)

it('finishes a mocked request in flight when disposed', async () => {
  interceptor.apply()
  const respond = Promise.withResolvers<void>()
  interceptor.on('request', async ({ controller }) => {
    await respond.promise
    controller.respondWith(
      new Response('mocked', {
        headers: { 'content-length': '6' },
      })
    )
  })

  const agent = new Agent()
  onTestFinished(() => agent.close())

  const responsePromise = fetch('http://localhost/resource', {
    dispatcher: agent,
  })
  await expect
    .poll(() => getConnectionStats(agent, 'http://localhost')?.running, {
      message: 'the request is in flight',
    })
    .toBe(1)

  interceptor.dispose()
  respond.resolve()

  const response = await responsePromise
  await expect(response.text()).resolves.toBe('mocked')

  await expect
    .poll(() => getConnectionStats(agent, 'http://localhost')?.connected ?? 0, {
      message: 'the mocked connection is closed once the request settles',
    })
    .toBe(0)
})

it('finishes a passed-through request in flight when disposed', async () => {
  const respond = Promise.withResolvers<void>()
  await using httpServer = await createTestHttpServer({
    defineRoutes(router) {
      router.get('/resource', async () => {
        await respond.promise
        return new Response('original')
      })
    },
  })
  interceptor.apply()

  const agent = new Agent()
  onTestFinished(() => agent.close())

  const url = httpServer.http.url('/resource')
  const responsePromise = fetch(url, { dispatcher: agent })
  await expect
    .poll(() => getConnectionStats(agent, url.origin)?.running, {
      message: 'the request is in flight',
    })
    .toBe(1)

  interceptor.dispose()
  respond.resolve()

  const response = await responsePromise
  await expect(response.text()).resolves.toBe('original')
})

it('finishes a request whose headers are still arriving when disposed', async () => {
  await using httpServer = await createTestHttpServer({
    defineRoutes(router) {
      router.get('/resource', () => new Response('original'))
    },
  })
  interceptor.apply()

  const url = httpServer.http.url('/resource')
  const socket = net.connect({ host: url.hostname, port: Number(url.port) })
  onTestFinished(() => {
    socket.destroy()
  })
  await once(socket, 'connect')

  const closeListener = vi.fn()
  socket.on('close', closeListener)
  const chunks: Array<Buffer> = []
  socket.on('data', (chunk) => chunks.push(chunk))

  socket.write(`GET /resource HTTP/1.1\r\nHost: ${url.host}\r\n`)
  await new Promise<void>((resolve) => setImmediate(resolve))

  interceptor.dispose()
  socket.write('\r\n')

  await expect
    .poll(() => Buffer.concat(chunks).toString(), {
      message: 'the request passes through to the server',
    })
    .toContain('original')
  expect(closeListener).not.toHaveBeenCalled()
})

it('finishes a mocked response being streamed when disposed', async () => {
  interceptor.apply()
  const release = Promise.withResolvers<void>()
  interceptor.on('request', ({ controller }) => {
    controller.respondWith(
      new Response(
        new ReadableStream({
          async start(stream) {
            stream.enqueue(new TextEncoder().encode('hel'))
            await release.promise
            stream.enqueue(new TextEncoder().encode('lo'))
            stream.close()
          },
        })
      )
    )
  })

  const agent = new Agent()
  onTestFinished(() => agent.close())

  const response = await fetch('http://localhost/resource', {
    dispatcher: agent,
  })
  const textPromise = response.text()
  await expect
    .poll(() => getConnectionStats(agent, 'http://localhost')?.running, {
      message: 'the response is being streamed',
    })
    .toBe(1)

  interceptor.dispose()
  release.resolve()

  await expect(textPromise).resolves.toBe('hello')
  await expect
    .poll(() => getConnectionStats(agent, 'http://localhost')?.connected ?? 0, {
      message: 'the mocked connection is closed once the response settles',
    })
    .toBe(0)
})

it('passes through a request yet to be written when disposed', async () => {
  await using httpServer = await createTestHttpServer({
    defineRoutes(router) {
      router.put('/resource', async ({ req }) => {
        return new Response(await req.text())
      })
    },
  })
  interceptor.apply()

  const request = http.request(httpServer.http.url('/resource'), {
    method: 'PUT',
  })
  await once(request, 'socket')
  await new Promise<void>((resolve) => setImmediate(resolve))

  interceptor.dispose()
  request.end('hello')

  const [response] = await toWebResponse(request)
  expect.soft(response.status).toBe(200)
  await expect(response.text()).resolves.toBe('hello')
})

it('passes through an Undici request yet to be written when disposed', async () => {
  await using httpServer = await createTestHttpServer({
    defineRoutes(router) {
      router.put('/resource', async ({ req }) => {
        return new Response(await req.text())
      })
    },
  })
  interceptor.apply()

  const agent = new Agent()
  onTestFinished(() => agent.close())

  const url = httpServer.http.url('/resource')
  const requestBody = new TransformStream<Uint8Array, Uint8Array>()
  const responsePromise = fetch(url, {
    method: 'PUT',
    dispatcher: agent,
    duplex: 'half',
    body: requestBody.readable,
  })
  await expect
    .poll(() => getConnectionStats(agent, url.origin)?.connected, {
      message: 'the client has connected',
    })
    .toBe(1)
  await new Promise<void>((resolve) => setImmediate(resolve))

  interceptor.dispose()

  const writer = requestBody.writable.getWriter()
  const [response] = await Promise.all([
    responsePromise,
    writer.write(new TextEncoder().encode('hello')),
    writer.close(),
  ])

  expect.soft(response.status).toBe(200)
  await expect(response.text()).resolves.toBe('hello')
})

it('destroys the idle connection reopened for an aborted request yet to be written when disposed', async () => {
  await using httpServer = await createTestHttpServer({
    defineRoutes(router) {
      router.put('/resource', async ({ req }) => {
        return new Response(await req.text())
      })
    },
  })
  interceptor.apply()

  const sockets: Array<net.Socket> = []
  const onConnected = (message: unknown) => {
    if (
      typeof message === 'object' &&
      message !== null &&
      'socket' in message &&
      message.socket instanceof net.Socket
    ) {
      sockets.push(message.socket)
    }
  }
  diagnosticsChannel.subscribe('undici:client:connected', onConnected)
  onTestFinished(() => {
    diagnosticsChannel.unsubscribe('undici:client:connected', onConnected)
    sockets.forEach((socket) => socket.destroy())
  })

  const abortController = new AbortController()
  const responsePromise = globalThis.fetch(httpServer.http.url('/resource'), {
    method: 'PUT',
    // @ts-expect-error Undocumented Node.js property.
    duplex: 'half',
    body: new TransformStream<Uint8Array, Uint8Array>().readable,
    signal: abortController.signal,
  })
  await expect.poll(() => sockets.length).toBe(1)
  await new Promise<void>((resolve) => setImmediate(resolve))

  /**
   * @note Undici destroys the connection of the aborted request and,
   * depending on its version, opens a new one in its place, which
   * nothing is written to.
   */
  abortController.abort()
  await expect(responsePromise).rejects.toThrow(
    expect.objectContaining({ name: 'AbortError' })
  )
  await setTimeout(50)

  interceptor.dispose()

  expect(
    sockets.filter((socket) => !socket.destroyed),
    'no connection is left open'
  ).toEqual([])
})

it('passes through a request yet to be written to a reused mocked connection when disposed', async () => {
  await using httpServer = await createTestHttpServer({
    defineRoutes(router) {
      router.put('/resource', async ({ req }) => {
        return new Response(await req.text())
      })
    },
  })
  interceptor.apply()
  interceptor.on('request', ({ controller }) => {
    controller.respondWith(
      new Response('mocked', {
        headers: { 'content-length': '6' },
      })
    )
  })

  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
  onTestFinished(() => agent.destroy())
  const socketFreePromise = once(agent, 'free')

  const url = httpServer.http.url('/resource')
  const mockedRequest = http.get(url, { agent })
  const [mockedResponse] = await toWebResponse(mockedRequest)
  await expect(mockedResponse.text()).resolves.toBe('mocked')
  await socketFreePromise

  const request = http.request(url, { method: 'PUT', agent })
  await once(request, 'socket')
  await new Promise<void>((resolve) => setImmediate(resolve))

  interceptor.dispose()
  request.end('hello')

  const [response] = await toWebResponse(request)
  expect.soft(request.reusedSocket).toBe(true)
  expect.soft(response.status).toBe(200)
  await expect(response.text()).resolves.toBe('hello')
})

it('passes through an Undici request yet to be written to a reused mocked connection when disposed', async () => {
  await using httpServer = await createTestHttpServer({
    defineRoutes(router) {
      router.put('/resource', async ({ req }) => {
        return new Response(await req.text())
      })
    },
  })
  interceptor.apply()
  interceptor.on('request', ({ controller }) => {
    controller.respondWith(
      new Response('mocked', {
        headers: { 'content-length': '6' },
      })
    )
  })

  const agent = new Agent()
  onTestFinished(() => agent.close())

  const url = httpServer.http.url('/resource')
  const mockedResponse = await fetch(url, { dispatcher: agent })
  await expect(mockedResponse.text()).resolves.toBe('mocked')
  await expect
    .poll(() => getConnectionStats(agent, url.origin)?.free, {
      message: 'the agent keeps the mocked connection alive',
    })
    .toBe(1)

  const requestBody = new TransformStream<Uint8Array, Uint8Array>()
  const responsePromise = fetch(url, {
    method: 'PUT',
    dispatcher: agent,
    duplex: 'half',
    body: requestBody.readable,
  })
  await expect
    .poll(() => getConnectionStats(agent, url.origin)?.running, {
      message: 'the request is dispatched to the kept-alive connection',
    })
    .toBe(1)
  await new Promise<void>((resolve) => setImmediate(resolve))

  interceptor.dispose()

  const writer = requestBody.writable.getWriter()
  const [response] = await Promise.all([
    responsePromise,
    writer.write(new TextEncoder().encode('hello')),
    writer.close(),
  ])

  expect.soft(response.status).toBe(200)
  await expect(response.text()).resolves.toBe('hello')
})

it('destroys a mocked connection whose response is yet to be read when disposed', async () => {
  interceptor.apply()
  interceptor.on('request', ({ controller }) => {
    controller.respondWith(
      new Response('mocked', {
        headers: { 'content-length': '6' },
      })
    )
  })

  const agent = new http.Agent({ keepAlive: true })
  onTestFinished(() => agent.destroy())

  const request = http.get('http://localhost/resource', { agent })
  const response = await new Promise<http.IncomingMessage>((resolve) => {
    request.on('response', resolve)
  })
  await new Promise<void>((resolve) => setImmediate(resolve))

  interceptor.dispose()

  expect(
    request.socket?.destroyed,
    'does not pass the connection through to the actual server'
  ).toBe(true)
  await expect(text(response)).resolves.toBe('mocked')
})
