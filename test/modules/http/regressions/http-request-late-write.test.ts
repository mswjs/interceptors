// @vitest-environment node
import http from 'node:http'
import https from 'node:https'
import { setTimeout } from 'node:timers/promises'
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
