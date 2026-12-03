import {describe, expect, it} from 'vitest'
import {generateRoomCode} from '../src/core/ids'
import {profileHolders} from '../src/host/engine/engine-process'
import {startPeer, waitFor} from './helpers'

describe('engine', () => {
  it('plays a YouTube video in the hidden browser and obeys the session', async () => {
    const peer = await startPeer({code: generateRoomCode(), name: 'Solo', direct: false})
    const status = () => peer.session.playerStatus()
    try {
      await waitFor('engine ready', () => peer.session.view().engineReady)
      await peer.session.addLink('ignored: the helper resolves a fixed video')
      await waitFor('video playing', () => status()?.state === 'playing' && (status()?.timeS ?? 0) > 1)
      expect(status()?.durationS).toBeGreaterThan(120)

      peer.session.togglePlay()
      await waitFor('paused', () => status()?.state === 'paused', 20_000)

      peer.session.seek(120)
      peer.session.togglePlay()
      await waitFor('playing after the seek', () => status()?.state === 'playing' && (status()?.timeS ?? 0) > 119, 40_000)
      // Cargar, pausar, saltar y reanudar son un puñado de órdenes; cientos = bucle orden/estado.
      console.log(`player commands during the test: ${peer.playerCommands()}`)
      expect(peer.playerCommands()).toBeLessThan(15)
    } finally {
      await peer.stop()
    }
  })

  // YouTube corta a los ~47 s (error 5) al navegador oculto con su huella de oculto (2026-12-03).
  it('the hidden engine and its YouTube iframe look like a regular browser', async () => {
    const peer = await startPeer({code: generateRoomCode(), name: 'Solo', direct: false})
    try {
      await waitFor('engine ready', () => peer.session.view().engineReady)
      await peer.session.addLink('ignored: the helper resolves a fixed video')
      await waitFor('video playing', () => peer.session.playerStatus()?.state === 'playing')
      const cdp = peer.engine.cdp
      if (cdp === undefined) throw new Error('no debugging pipe')
      const {targetInfos} = await cdp.send<{targetInfos: {targetId: string; type: string; url: string}[]}>('Target.getTargets')
      const page = targetInfos.find(target => target.type === 'page')
      const youtube = targetInfos.find(target => target.type === 'iframe' && target.url.startsWith('https://www.youtube'))
      expect(page?.url).toContain('http://localhost:')
      expect(youtube).toBeDefined()
      for (const target of [page, youtube]) {
        const {sessionId} = await cdp.send<{sessionId: string}>('Target.attachToTarget', {targetId: target?.targetId, flatten: true})
        const {result} = await cdp.send<{result: {value: {ua: string; webdriver: boolean; versions: number; arch: string}}}>(
          'Runtime.evaluate',
          {
            expression: `navigator.userAgentData.getHighEntropyValues(['fullVersionList', 'architecture']).then(h => ({ua: navigator.userAgent, webdriver: navigator.webdriver, versions: h.fullVersionList.length, arch: h.architecture}))`,
            awaitPromise: true,
            returnByValue: true
          },
          sessionId
        )
        expect(result.value.ua).not.toContain('Headless')
        expect(result.value.webdriver).toBe(false)
        // Con `--user-agent` estas quedaban vacías: la identidad no cuadraba.
        expect(result.value.versions).toBeGreaterThan(0)
        expect(result.value.arch).not.toBe('')
        await cdp.send('Target.detachFromTarget', {sessionId})
      }
    } finally {
      await peer.stop()
    }
  })

  // Los vídeos de demostración se incrustan desde cualquier origen; los de música, no desde una IP (error 150).
  it('plays an ordinary music video, not only the API demos', async () => {
    const music = {videoId: 'dQw4w9WgXcQ', title: 'Never Gonna Give You Up', author: 'Rick Astley'}
    const peer = await startPeer({code: generateRoomCode(), name: 'Solo', direct: false, videos: [music]})
    const status = () => peer.session.playerStatus()
    try {
      await waitFor('engine ready', () => peer.session.view().engineReady)
      await peer.session.addLink('ignored: the helper resolves a fixed video')
      await waitFor('music video playing', () => status()?.state === 'playing' && (status()?.timeS ?? 0) > 1)
    } finally {
      await peer.stop()
    }
  })

  // Un usuario: el Edge lanzado salía con 0 en milisegundos y otro Edge seguía con nuestro perfil.
  it('follows a browser that relaunched itself, and stops it by its profile', async () => {
    const peer = await startPeer({code: generateRoomCode(), name: 'Solo', direct: false, handoff: true})
    const status = () => peer.session.playerStatus()
    let stopped = false
    try {
      await waitFor('engine ready after the hand-off', () => peer.session.view().engineReady)
      expect(peer.engine.running).toBe(true)
      expect((await profileHolders(peer.profileDir)).length).toBeGreaterThan(0)
      await peer.session.addLink('ignored: the helper resolves a fixed video')
      await waitFor('video playing', () => status()?.state === 'playing' && (status()?.timeS ?? 0) > 1)
      await peer.stop()
      stopped = true
      expect(await profileHolders(peer.profileDir)).toEqual([])
    } finally {
      if (!stopped) await peer.stop()
    }
  })
})
