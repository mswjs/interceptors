// @vitest-environment node
import http from 'node:http'
import https from 'node:https'
import { Readable } from 'node:stream'
import { setTimeout } from 'node:timers/promises'
import { request as undiciRequest } from 'undici'
import { HttpRequestInterceptor } from '#/src/interceptors/http'

/**
 * @note Unlike the client interceptors, this interceptor provides no
 * request context for the connection, so nothing but the socket itself
 * tells an HTTP client that is yet to write from a client waiting for
 * the server to speak first.
 */
const interceptor = new HttpRequestInterceptor()

beforeAll(() => {
  interceptor.apply()
})

afterEach(() => {
  interceptor.removeAllListeners()
})

afterAll(() => {
  interceptor.dispose()
})

it.each([
  ['HTTP', http, 'http://example.test/resource'],
  ['HTTPS', https, 'https://example.test/resource'],
])(
  'intercepts an %s request ended after the client started reading the socket',
  async (_, protocol, url) => {
    const requestListener = vi.fn()
    interceptor.on('request', ({ request, controller }) => {
      requestListener(request.method, request.url)
      controller.respondWith(new Response('mocked'))
    })

    const responseText = await new Promise<string>((resolve, reject) => {
      const request = protocol.request(url, { method: 'PUT' })
      request.on('response', (response) => {
        const chunks: Array<Buffer> = []
        response.on('data', (chunk) => {
          chunks.push(chunk)
        })
        response.on('end', () => {
          resolve(Buffer.concat(chunks).toString())
        })
      })
      request.on('error', reject)

      /**
       * @note The client attaches its socket readers as soon as it gets
       * the socket but writes the request headers only once the body is
       * ended (e.g. a piped request body).
       */
      setTimeout(20).then(() => {
        request.end('hello')
      })
    })

    expect(responseText).toBe('mocked')
    expect(requestListener).toHaveBeenCalledWith('PUT', url)
  }
)

it('intercepts an Undici request whose body arrives after the client started reading the socket', async () => {
  const requestListener = vi.fn()
  interceptor.on('request', async ({ request, controller }) => {
    requestListener(request.method, request.url)
    controller.respondWith(new Response(await request.text()))
  })

  /**
   * @note Undici attaches its socket readers on connect but writes
   * the request headers only with the first chunk of the request body.
   */
  const response = await undiciRequest('http://example.test/resource', {
    method: 'PUT',
    body: Readable.from(
      (async function* () {
        await setTimeout(20)
        yield 'hello'
      })()
    ),
  })

  expect.soft(response.statusCode).toBe(200)
  await expect(response.body.text()).resolves.toBe('hello')
  expect(requestListener).toHaveBeenCalledExactlyOnceWith(
    'PUT',
    'http://example.test/resource'
  )
})

it('intercepts a global fetch request whose body arrives after the client started reading the socket', async () => {
  const requestListener = vi.fn()
  interceptor.on('request', async ({ request, controller }) => {
    requestListener(request.method, request.url)
    controller.respondWith(new Response(await request.text()))
  })

  /**
   * @note The global fetch uses the Undici bundled with Node.js,
   * which differs from the installed "undici" package.
   */
  const response = await fetch('http://example.test/resource', {
    method: 'PUT',
    // @ts-expect-error Undocumented Node.js property.
    duplex: 'half',
    body: new ReadableStream({
      async pull(controller) {
        await setTimeout(20)
        controller.enqueue(new TextEncoder().encode('hello'))
        controller.close()
      },
    }),
  })

  expect.soft(response.status).toBe(200)
  await expect(response.text()).resolves.toBe('hello')
  expect(requestListener).toHaveBeenCalledExactlyOnceWith(
    'PUT',
    'http://example.test/resource'
  )
})
