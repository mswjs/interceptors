// @vitest-environment node
import http from 'node:http'
import https from 'node:https'
import { HttpRequestInterceptor } from '#/src/interceptors/http'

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
  ['http', http],
  ['https', https],
] as const)(
  'emits "close" on the %s socket after the response end callbacks settle',
  async (protocol, client) => {
    interceptor.on('request', ({ controller }) => {
      /**
       * @note A response without "Content-Length" is read until the
       * end of the connection, so the client destroys the socket once
       * the response ends.
       */
      controller.respondWith(
        new Response('Internal server error', { status: 500 })
      )
    })

    const events = await new Promise<Array<string>>((resolve, reject) => {
      const events: Array<string> = []
      const request = client.get(`${protocol}://example.test/resource`)
      request.on('error', reject)
      request.on('response', (response) => {
        response.socket.on('close', () => {
          events.push('socket close')
          resolve(events)
        })
        response.resume()
        response.on('end', () => {
          events.push('response end')
          queueMicrotask(() => events.push('microtask'))
          process.nextTick(() => events.push('nextTick'))
        })
      })
    })

    /**
     * @note The "close" of a real socket is emitted from its handle's
     * close callback, after the client's code following the response
     * end has run. Clients may still read the socket state that its
     * "close" listeners tear down (e.g. "TLSSocket" nulls its response
     * on "close" but clears its "ssl" only in a later "setImmediate").
     */
    expect(events).toHaveLength(4)
    expect(events.slice(0, 3)).toEqual(
      expect.arrayContaining(['response end', 'nextTick', 'microtask'])
    )
    expect(events.at(-1)).toBe('socket close')
  }
)
