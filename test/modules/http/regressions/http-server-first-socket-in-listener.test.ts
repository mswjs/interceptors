// @vitest-environment node
/**
 * @see https://github.com/mswjs/msw/issues/2842
 */
import net from 'node:net'
import { FetchInterceptor } from '@mswjs/interceptors/fetch'
import { createRawTestServer } from '#/test/helpers'

const interceptor = new FetchInterceptor()

beforeAll(() => {
  interceptor.apply()
})

afterEach(() => {
  interceptor.removeAllListeners()
})

afterAll(() => {
  interceptor.dispose()
})

function readGreeting(port: number, hostname: string) {
  const greeting = Promise.withResolvers<string>()
  const socket = net.connect(port, hostname)

  socket.once('data', (data) => {
    greeting.resolve(data.toString())
    socket.destroy()
  })
  socket.once('error', greeting.reject)

  return greeting.promise
}

it('passes through a server-first connection opened inside a request listener', async () => {
  await using server = await createRawTestServer(() => {
    return net.createServer((socket) => {
      socket.end('220 ready\r\n')
    })
  })

  interceptor.on('request', async ({ controller }) => {
    const greeting = await readGreeting(server.port, server.hostname)
    controller.respondWith(new Response(greeting))
  })

  const response = await fetch('http://localhost/greeting', {
    signal: AbortSignal.timeout(2000),
  })

  await expect(response.text()).resolves.toBe('220 ready\r\n')
})
