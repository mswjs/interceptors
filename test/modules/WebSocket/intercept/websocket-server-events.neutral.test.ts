import { WebSocketInterceptor } from '@mswjs/interceptors/WebSocket'
import { getTestServer } from '#/test/setup/vitest'
import { waitForWebSocketEvent } from '../utils/wait-for-web-socket-event'

const server = getTestServer()
const interceptor = new WebSocketInterceptor()

beforeAll(() => {
  interceptor.apply()
})

afterEach(() => {
  interceptor.removeAllListeners()
})

afterAll(() => {
  interceptor.dispose()
})

it('emits a MessageEvent on incoming server message', async () => {
  const serverMessageListener = vi.fn()
  interceptor.once('connection', ({ server }) => {
    server.connect()
    server.addEventListener('message', serverMessageListener)
  })

  const url = server.ws.url('/?greet')
  const clientMessageListener = vi.fn()
  const ws = new WebSocket(url)
  ws.onmessage = (event) => clientMessageListener(event)

  // Must dispatch the correct incoming server MessageEvent.
  await vi.waitFor(() => {
    expect(serverMessageListener).toHaveBeenCalledOnce()
    const event = serverMessageListener.mock.calls[0][0] as MessageEvent

    expect(event).toBeInstanceOf(MessageEvent)
    expect(event.type).toBe('message')
    expect(event.data).toBe('hello world')
    expect(event.origin).toBe(url.origin)
    expect(event.cancelable).toBe(true)
    expect(event.defaultPrevented).toBe(false)
  })

  // Must dispatch the correct received client MessageEvent.
  await vi.waitFor(() => {
    expect(clientMessageListener).toHaveBeenCalledOnce()

    const event = clientMessageListener.mock.calls[0][0] as MessageEvent
    expect(event).toBeInstanceOf(MessageEvent)
    expect(event.type).toBe('message')
    expect(event.data).toBe('hello world')
    expect(event.origin).toBe(url.origin)
  })

  ws.close()
})

it('prevents the default server-to-client message forwarding', async () => {
  const serverMessageListener = vi.fn()
  interceptor.once('connection', ({ server }) => {
    server.connect()
    server.addEventListener('message', (event) => {
      event.preventDefault()
      serverMessageListener()
    })
  })

  const clientMessageListener = vi.fn()
  const ws = new WebSocket(server.ws.url('/?greet'))
  ws.onmessage = (event) => clientMessageListener(event)

  await vi.waitFor(() => {
    expect(serverMessageListener).toHaveBeenCalledOnce()
    expect(clientMessageListener).not.toHaveBeenCalled()
  })

  ws.close()
})

it('delivers a mocked message before the server messages that follow it', async () => {
  interceptor.once('connection', ({ client, server }) => {
    server.connect()
    server.addEventListener('message', (event) => {
      if (event.data === 'hello world') {
        event.preventDefault()
        client.send('mocked hello world')
      }
    })
  })

  const clientMessageListener = vi.fn()
  const ws = new WebSocket(server.ws.url('/?greet&greet-binary'))
  onTestFinished(() => ws.close())
  ws.binaryType = 'arraybuffer'
  ws.onmessage = (event) => clientMessageListener(event.data)

  await expect
    .poll(() => clientMessageListener)
    .toHaveBeenNthCalledWith(1, 'mocked hello world')
  await expect
    .poll(() => clientMessageListener)
    .toHaveBeenNthCalledWith(2, new TextEncoder().encode('hello').buffer)
  expect(clientMessageListener).toHaveBeenCalledTimes(2)
})

it('does not forward the server messages after the client closes', async () => {
  interceptor.once('connection', ({ client, server }) => {
    server.connect()
    server.addEventListener('message', (event) => {
      if (event.data === 'hello world') {
        client.close()
      }
    })
  })

  const clientMessageListener = vi.fn()
  const ws = new WebSocket(server.ws.url('/?greet&greet-binary'))
  ws.binaryType = 'arraybuffer'
  ws.onmessage = (event) => clientMessageListener(event.data)

  await waitForWebSocketEvent('close', ws)

  expect(clientMessageListener).toHaveBeenCalledExactlyOnceWith('hello world')
})
