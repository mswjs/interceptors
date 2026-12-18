// @vitest-environment node
import http from 'node:http'
import { once } from 'node:events'
import { HttpRequestInterceptor } from '#/src/interceptors/http'
import { toWebResponse } from '#/test/helpers'

const interceptor = new HttpRequestInterceptor()

beforeAll(() => {
  interceptor.apply()
})

afterAll(() => {
  interceptor.dispose()
})

it('ignores response body in a mocked response to a HEAD request', async () => {
  interceptor.once('request', ({ controller }) => {
    controller.respondWith(
      new Response('hello world', {
        headers: {
          'x-custom-header': 'yes',
        },
      })
    )
  })

  const request = http.request('http://example.com', { method: 'HEAD' }).end()
  const [response] = await toWebResponse(request)

  expect(response.status).toBe(200)
  expect(response.headers.get('x-custom-header')).toBe('yes')
  await expect(response.text(), 'Ignores the response body').resolves.toBe('')
})

it('does not fail the next request on the same socket if the response stream to a HEAD request errors', async () => {
  const stream = new TransformStream<Uint8Array, Uint8Array>()

  interceptor.on('request', ({ request, controller }) => {
    if (request.method === 'HEAD') {
      return controller.respondWith(
        new Response(stream.readable, {
          headers: { 'content-length': '11' },
        })
      )
    }

    controller.respondWith(new Response('hello world'))
  })
  onTestFinished(() => {
    interceptor.removeAllListeners()
  })

  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
  onTestFinished(() => agent.destroy())
  const socketFreePromise = once(agent, 'free')

  const headRequest = http
    .request('http://example.com', { method: 'HEAD', agent })
    .end()
  const [headResponse] = await toWebResponse(headRequest)
  await expect(headResponse.text()).resolves.toBe('')
  await socketFreePromise

  const nextRequest = http.get('http://example.com', { agent })
  await stream.writable.abort(new Error('stream error'))

  const [nextResponse] = await toWebResponse(nextRequest)
  expect.soft(nextRequest.reusedSocket).toBe(true)
  await expect(nextResponse.text()).resolves.toBe('hello world')
})
