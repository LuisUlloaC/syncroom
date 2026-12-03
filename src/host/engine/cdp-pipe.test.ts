import {PassThrough} from 'node:stream'
import {describe, expect, it} from 'vitest'
import {CdpPipe, type CdpEvent} from './cdp-pipe'

function setup() {
  const toBrowser = new PassThrough()
  const fromBrowser = new PassThrough()
  const sent: Record<string, unknown>[] = []
  let pending = ''
  toBrowser.on('data', (chunk: Buffer) => {
    pending += chunk.toString()
    let end: number
    while ((end = pending.indexOf('\0')) >= 0) {
      sent.push(JSON.parse(pending.slice(0, end)) as Record<string, unknown>)
      pending = pending.slice(end + 1)
    }
  })
  const pipe = new CdpPipe(toBrowser, fromBrowser)
  const reply = (message: unknown): void => {
    fromBrowser.write(`${JSON.stringify(message)}\0`)
  }
  return {pipe, sent, reply, fromBrowser, toBrowser}
}

const tick = (): Promise<void> => new Promise(done => setImmediate(done))

describe('CdpPipe', () => {
  it('sends null-terminated commands with increasing ids and resolves with the result', async () => {
    const {pipe, sent, reply} = setup()
    const first = pipe.send('Target.getTargets')
    const second = pipe.send('Page.navigate', {url: 'about:blank'}, 'S1')
    await tick()
    expect(sent).toEqual([
      {id: 1, method: 'Target.getTargets', params: {}},
      {id: 2, method: 'Page.navigate', params: {url: 'about:blank'}, sessionId: 'S1'}
    ])
    reply({id: 2, result: {frameId: 'F'}})
    reply({id: 1, result: {targetInfos: []}})
    await expect(first).resolves.toEqual({targetInfos: []})
    await expect(second).resolves.toEqual({frameId: 'F'})
  })

  it('rejects a command the browser answers with an error', async () => {
    const {pipe, reply} = setup()
    const call = pipe.send('Emulation.setUserAgentOverride', {}, 'W')
    reply({id: 1, error: {code: -32601, message: "'Emulation.setUserAgentOverride' wasn't found"}})
    await expect(call).rejects.toThrow("wasn't found")
  })

  it('delivers events with their session, also when a message arrives in pieces', async () => {
    const {pipe, fromBrowser} = setup()
    const events: CdpEvent[] = []
    pipe.onEvent(event => events.push(event))
    const raw = `${JSON.stringify({method: 'Target.attachedToTarget', params: {sessionId: 'C', name: 'ñandú'}, sessionId: 'P'})}\0`
    const bytes = Buffer.from(raw)
    // Corta en mitad de la «ñ» (2 bytes en UTF-8).
    const cut = bytes.indexOf(Buffer.from('ñ')) + 1
    fromBrowser.write(bytes.subarray(0, cut))
    fromBrowser.write(bytes.subarray(cut))
    await tick()
    expect(events).toEqual([{method: 'Target.attachedToTarget', params: {sessionId: 'C', name: 'ñandú'}, sessionId: 'P'}])
  })

  it('rejects what is pending, and what is sent later, once the browser closes the pipe', async () => {
    const {pipe, fromBrowser} = setup()
    const call = pipe.send('Target.getTargets')
    fromBrowser.end()
    await expect(call).rejects.toThrow('closed the debugging pipe')
    await expect(pipe.send('Page.enable')).rejects.toThrow('closed the debugging pipe')
  })

  it('a broken pipe towards the browser does not throw', async () => {
    const {pipe, toBrowser} = setup()
    const call = pipe.send('Target.getTargets')
    toBrowser.destroy(new Error('EPIPE'))
    await expect(call).rejects.toThrow('EPIPE')
  })
})
