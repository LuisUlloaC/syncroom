import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {RoomState} from '../core/room-state'
import type {PlayerCommand, PlayerStatus} from '../core/sync'
import type {RoomMessage, VideoMeta} from '../core/types'
import type {EngineLink, EngineToHost, HostToEngine} from '../protocol/bridge'
import {RoomSession, type SessionOptions} from './session'

class FakeLink implements EngineLink {
  sent: HostToEngine[] = []
  private listener: ((msg: EngineToHost) => void) | undefined

  send(msg: HostToEngine): void {
    this.sent.push(msg)
  }
  onMessage(listener: (msg: EngineToHost) => void): () => void {
    this.listener = listener
    return () => {
      this.listener = undefined
    }
  }
  emit(msg: EngineToHost): void {
    this.listener?.(msg)
  }
  private lost: (() => void) | undefined
  onDisconnect(listener: () => void): () => void {
    this.lost = listener
    return () => {
      this.lost = undefined
    }
  }
  drop(): void {
    this.lost?.()
  }
  take(): HostToEngine[] {
    const sent = this.sent
    this.sent = []
    return sent
  }
}

const FIRST: VideoMeta = {videoId: 'aaaaaaaaaaa', title: 'First', author: 'A'}
const SECOND: VideoMeta = {videoId: 'bbbbbbbbbbb', title: 'Second', author: 'B'}

function setup(over: Partial<SessionOptions> = {}) {
  const link = new FakeLink()
  const session = new RoomSession({
    code: 'ABCD2345',
    peerId: 'me',
    name: 'Me',
    ownerKey: 'key-me',
    claim: false,
    direct: true,
    relays: ['wss://relay.example'],
    volume: 60,
    link,
    resolve: async () => ({metas: [FIRST], truncated: false, startIndex: 0}),
    ...over
  })
  session.start()
  return {link, session}
}

const twoTracks = {resolve: async () => ({metas: [FIRST, SECOND], truncated: false, startIndex: 0})}

const playing = (videoId: string, timeS: number): PlayerStatus => ({videoId, state: 'playing', timeS, durationS: 200})

const commands = (sent: HostToEngine[]): PlayerCommand[] => sent.flatMap(m => (m.t === 'player' ? [m.cmd] : []))
const roomMessages = (sent: HostToEngine[]): RoomMessage[] => sent.flatMap(m => (m.t === 'send' ? [m.msg] : []))
const sends = (sent: HostToEngine[]): Array<[string, boolean]> =>
  sent.flatMap(m => (m.t === 'send' ? [[m.msg.type, m.relay] as [string, boolean]] : []))

function remotePeer(id: string): RoomState {
  return new RoomState({peerId: id, name: id.toUpperCase(), ownerKey: `key-${id}`, now: () => Date.now()})
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-10-06T12:00:00Z'))
})

afterEach(() => {
  vi.useRealTimers()
})

describe('engine lifecycle', () => {
  it('does not talk to the engine before it is ready', async () => {
    const {link, session} = setup()
    await session.addLink('x')
    vi.advanceTimersByTime(20_000)
    expect(link.sent).toEqual([])
    expect(session.view().tracks).toHaveLength(1)
    expect(session.view().engineReady).toBe(false)
  })

  it('joins the room and loads the current track when the engine is ready', async () => {
    const {link, session} = setup()
    await session.addLink('x')
    link.emit({t: 'ready'})
    const sent = link.take()
    expect(sent[0]).toEqual({t: 'join', code: 'ABCD2345', direct: true, relays: ['wss://relay.example']})
    expect(sent[1]).toEqual({t: 'volume', value: 60})
    expect(sends(sent)).toEqual([['hello', true]])
    expect(commands(sent)).toEqual([{type: 'load', videoId: 'aaaaaaaaaaa', startS: 0, playing: true}])
    expect(session.view().engineReady).toBe(true)
  })

  it('rejoins and reloads after the engine restarts', async () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    await session.addLink('x')
    link.emit({t: 'status', status: playing('aaaaaaaaaaa', 0)})
    vi.advanceTimersByTime(42_000)
    link.take()

    link.emit({t: 'ready'})
    const sent = link.take()
    expect(sent[0]).toMatchObject({t: 'join', code: 'ABCD2345'})
    expect(sends(sent)).toEqual([['hello', true]])
    const [load] = commands(sent)
    expect(load).toMatchObject({type: 'load', videoId: 'aaaaaaaaaaa', playing: true})
    expect(load?.type === 'load' ? load.startS : -1).toBeCloseTo(42, 1)
  })

  it('says goodbye and stops ticking on dispose', () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    link.take()
    session.dispose()
    const sent = link.take()
    expect(sends(sent)).toEqual([['bye', true]])
    expect(sent.at(-1)).toEqual({t: 'leave'})
    vi.advanceTimersByTime(60_000)
    link.emit({t: 'ready'})
    expect(link.take()).toEqual([])
  })
})

describe('queue and playback', () => {
  it('adding a link broadcasts it and loads it', async () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    link.take()
    expect(await session.addLink('https://youtu.be/aaaaaaaaaaa')).toEqual({added: 1, truncated: false})
    const sent = link.take()
    expect(sends(sent)).toEqual([
      ['add', true],
      ['playback', true]
    ])
    expect(commands(sent)).toEqual([{type: 'load', videoId: 'aaaaaaaaaaa', startS: 0, playing: true}])
  })

  it('adding with next puts the new track right after the current one', async () => {
    const metas = [FIRST, SECOND, {videoId: 'ccccccccccc', title: 'Third', author: 'C'}]
    let call = 0
    const {link, session} = setup({resolve: async () => ({metas: [metas[call++] ?? FIRST], truncated: false, startIndex: 0})})
    link.emit({t: 'ready'})
    await session.addLink('first')
    await session.addLink('second')
    link.take()
    expect(await session.addLink('third', {next: true})).toEqual({added: 1, truncated: false})
    expect(session.view().tracks.map(track => track.title)).toEqual(['First', 'Third', 'Second'])
    expect(sends(link.take())).toEqual([
      ['add', true],
      ['move', true]
    ])
  })

  it('adding with next to an empty room just plays it', async () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    link.take()
    expect(await session.addLink('x', {next: true})).toEqual({added: 1, truncated: false})
    expect(sends(link.take())).toEqual([
      ['add', true],
      ['playback', true]
    ])
  })

  it('a resolver failure adds nothing and reaches the caller', async () => {
    const {link, session} = setup({
      resolve: async () => {
        throw new Error('invalid-link')
      }
    })
    link.emit({t: 'ready'})
    link.take()
    await expect(session.addLink('nope')).rejects.toThrow('invalid-link')
    expect(session.view().tracks).toEqual([])
    expect(link.take()).toEqual([])
  })

  it('toggles pause for everyone and pauses the player', async () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    await session.addLink('x')
    link.emit({t: 'status', status: playing('aaaaaaaaaaa', 0)})
    link.take()
    session.togglePlay()
    const sent = link.take()
    expect(roomMessages(sent)).toHaveLength(1)
    expect(roomMessages(sent)[0]).toMatchObject({type: 'playback', playback: {playing: false}})
    expect(commands(sent)).toEqual([{type: 'pause'}])
    expect(session.view().playback.playing).toBe(false)
  })

  it('seeks the player when someone seeks', async () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    await session.addLink('x')
    link.emit({t: 'status', status: playing('aaaaaaaaaaa', 0)})
    link.take()
    session.seek(90)
    expect(commands(link.take())).toEqual([{type: 'seek', timeS: 90}])
  })

  it('plays a chosen track, skips and removes', async () => {
    const {link, session} = setup(twoTracks)
    link.emit({t: 'ready'})
    await session.addLink('x')
    link.take()
    const [first, second] = session.view().tracks
    session.playNow(second?.id ?? '')
    expect(commands(link.take())).toEqual([{type: 'load', videoId: 'bbbbbbbbbbb', startS: 0, playing: true}])
    session.remove(second?.id ?? '')
    expect(session.view().tracks.map(t => t.id)).toEqual([first?.id])
    expect(commands(link.take())).toEqual([{type: 'stop'}])
    session.togglePlay()
    expect(commands(link.take())).toEqual([{type: 'load', videoId: 'aaaaaaaaaaa', startS: 0, playing: true}])
    session.next()
    expect(session.view().playback.trackId).toBeNull()
  })

  it('moves on when the player reports the end of the current video', async () => {
    const {link, session} = setup(twoTracks)
    link.emit({t: 'ready'})
    await session.addLink('x')
    link.take()
    link.emit({t: 'ended', videoId: 'zzzzzzzzzzz'})
    expect(link.take()).toEqual([])
    link.emit({t: 'ended', videoId: 'aaaaaaaaaaa'})
    const sent = link.take()
    expect(sends(sent)).toEqual([['playback', true]])
    expect(commands(sent)).toEqual([{type: 'load', videoId: 'bbbbbbbbbbb', startS: 0, playing: true}])
  })

  it('reloads the video where it should be after a player error 5, and gives up after 3 retries', async () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    await session.addLink('x')
    link.take()
    vi.advanceTimersByTime(47_000)
    link.emit({t: 'status', status: playing('aaaaaaaaaaa', 47)})
    link.take()
    for (let retry = 1; retry <= 3; retry++) {
      link.emit({t: 'error', videoId: 'aaaaaaaaaaa', code: 5})
      const [load] = commands(link.take())
      expect(load).toMatchObject({type: 'load', videoId: 'aaaaaaaaaaa', playing: true})
      expect(load?.type === 'load' ? load.startS : 0).toBeCloseTo(47, 0)
      expect(session.view().tracks[0]?.unplayable).toBe(false)
    }
    link.emit({t: 'error', videoId: 'aaaaaaaaaaa', code: 5})
    expect(commands(link.take())).toEqual([{type: 'stop'}])
    expect(session.view().tracks[0]?.unplayable).toBe(true)
  })

  it('marks an unplayable video for this user only', async () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    await session.addLink('x')
    link.take()
    link.emit({t: 'error', videoId: 'aaaaaaaaaaa', code: 999})
    expect(session.view().tracks[0]?.unplayable).toBe(false)
    link.emit({t: 'error', videoId: 'aaaaaaaaaaa', code: 150})
    const sent = link.take()
    expect(session.view().tracks[0]?.unplayable).toBe(true)
    expect(commands(sent)).toEqual([{type: 'stop'}])
    expect(roomMessages(sent)).toEqual([])
    vi.advanceTimersByTime(5000)
    expect(commands(link.take())).toEqual([])
  })
})

describe('engine diagnostics', () => {
  it('forwards engine log lines and records a fault in the view', () => {
    const lines: string[] = []
    const {link, session} = setup({log: text => lines.push(text)})
    link.emit({t: 'log', text: 'page loaded'})
    link.emit({t: 'fault', code: 'youtube-unreachable'})
    link.emit({t: 'ready'})
    expect(lines.some(l => l.includes('page loaded'))).toBe(true)
    expect(lines.some(l => l.includes('youtube-unreachable'))).toBe(true)
    expect(session.view().fault).toBe('youtube-unreachable')
    expect(session.view().engineReady).toBe(true)
  })

  it('clears the fault when a new engine comes up healthy', () => {
    const {link, session} = setup()
    link.emit({t: 'fault', code: 'youtube-unreachable'})
    link.emit({t: 'ready'})
    link.drop()
    link.emit({t: 'ready'})
    expect(session.view().fault).toBeUndefined()
  })
})

describe('engine watchdog', () => {
  it('reports a failure when the engine never says ready', () => {
    const {session} = setup()
    const failed = vi.fn()
    session.onEngineFailure(failed)
    session.expectEngine()
    vi.advanceTimersByTime(19_000)
    expect(failed).not.toHaveBeenCalled()
    vi.advanceTimersByTime(2000)
    expect(failed).toHaveBeenCalledTimes(1)
  })

  it('does not complain when ready arrives in time', () => {
    const {link, session} = setup()
    const failed = vi.fn()
    session.onEngineFailure(failed)
    session.expectEngine()
    vi.advanceTimersByTime(5000)
    link.emit({t: 'ready'})
    vi.advanceTimersByTime(60_000)
    expect(failed).not.toHaveBeenCalled()
  })

  it('reports a failure and stops talking when the link drops after ready', () => {
    const {link, session} = setup()
    const failed = vi.fn()
    session.onEngineFailure(failed)
    session.expectEngine()
    link.emit({t: 'ready'})
    link.take()
    link.drop()
    expect(failed).toHaveBeenCalledTimes(1)
    expect(session.view().engineReady).toBe(false)
    session.togglePlay()
    vi.advanceTimersByTime(10_000)
    expect(link.take()).toEqual([])
  })

  it('ignores a drop while nothing was ready', () => {
    const {link, session} = setup()
    const failed = vi.fn()
    session.onEngineFailure(failed)
    link.drop()
    expect(failed).not.toHaveBeenCalled()
  })
})

describe('drift', () => {
  it('reconciles as soon as the player reports a change of state', async () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    await session.addLink('x')
    session.togglePlay()
    link.take()
    link.emit({t: 'status', status: playing('aaaaaaaaaaa', 0.5)})
    expect(commands(link.take())).toEqual([{type: 'pause'}])
  })

  it('corrects drift on the periodic check but tolerates small differences', async () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    await session.addLink('x')
    link.emit({t: 'status', status: playing('aaaaaaaaaaa', 0)})
    link.take()
    vi.advanceTimersByTime(5000)
    expect(commands(link.take())).toEqual([{type: 'seek', timeS: 5}])
    link.emit({t: 'status', status: playing('aaaaaaaaaaa', 9)})
    vi.advanceTimersByTime(5000)
    expect(commands(link.take())).toEqual([])
  })

  it('ignores a stale status right after loading another video', async () => {
    const {link, session} = setup(twoTracks)
    link.emit({t: 'ready'})
    await session.addLink('x')
    link.emit({t: 'status', status: playing('aaaaaaaaaaa', 3)})
    session.next()
    link.take()
    link.emit({t: 'status', status: playing('aaaaaaaaaaa', 4)})
    vi.advanceTimersByTime(5000)
    expect(commands(link.take())).toEqual([])
    expect(session.playerStatus()?.videoId).toBe('bbbbbbbbbbb')
  })
})

describe('network', () => {
  it('applies room messages and answers newcomers with the state', async () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    link.take()
    const other = remotePeer('other')
    for (const o of [...other.join(), ...other.addTracks([SECOND])]) link.emit({t: 'msg', msg: o.msg, via: 'direct'})
    expect(session.view().tracks.map(t => t.videoId)).toEqual(['bbbbbbbbbbb'])
    const afterOther = link.take()
    expect(sends(afterOther)).toEqual([['state', true]])
    const [load] = commands(afterOther)
    expect(load).toMatchObject({type: 'load', videoId: 'bbbbbbbbbbb', playing: true})

    const late = remotePeer('late')
    for (const o of late.join()) link.emit({t: 'msg', msg: o.msg, via: 'relay'})
    expect(sends(link.take())).toEqual([['state', true]])
    expect(session.view().peers.map(p => p.name)).toEqual(['Me', 'LATE', 'OTHER'])
  })

  it('ignores malformed network messages', () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    link.take()
    link.emit({t: 'msg', msg: null, via: 'relay'})
    link.emit({t: 'msg', msg: 'boom', via: 'direct'})
    link.emit({t: 'msg', msg: {type: 'add', from: 'x', tracks: [{id: 1}]}, via: 'relay'})
    link.emit({t: 'msg', msg: {type: 'playback', from: 'x', playback: {positionS: 'NaN'}}, via: 'relay'})
    expect(session.view().tracks).toEqual([])
    expect(session.view().peers).toHaveLength(1)
    expect(link.take()).toEqual([])
  })

  it('sends heartbeats, relay beacons and pings on schedule', () => {
    const {link} = setup()
    link.emit({t: 'ready'})
    for (const o of remotePeer('other').join()) link.emit({t: 'msg', msg: o.msg, via: 'relay'})
    link.take()
    vi.advanceTimersByTime(5000)
    expect(sends(link.take())).toEqual([['hello', false]])
    vi.advanceTimersByTime(5000)
    expect(sends(link.take())).toEqual([
      ['hello', false],
      ['ping', false]
    ])
    vi.advanceTimersByTime(5000)
    expect(sends(link.take())).toEqual([['hello', true]])
  })

  it('expires peers that go silent', () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    for (const o of remotePeer('other').join()) link.emit({t: 'msg', msg: o.msg, via: 'relay'})
    expect(session.view().peers).toHaveLength(2)
    vi.advanceTimersByTime(40_000)
    expect(session.view().peers).toHaveLength(1)
  })
})

describe('view', () => {
  it('describes the room for the interface', async () => {
    const {link, session} = setup()
    const listener = vi.fn()
    session.onChange(listener)
    link.emit({t: 'ready'})
    await session.addLink('x')
    link.emit({t: 'status', status: playing('aaaaaaaaaaa', 0)})
    link.emit({t: 'net', directPeers: 2, relaysOk: 4})
    vi.advanceTimersByTime(3000)
    const view = session.view()
    expect(view.code).toBe('ABCD2345')
    expect(view.me).toEqual({id: 'me', name: 'Me'})
    expect(view.tracks).toEqual([
      {id: view.tracks[0]?.id, videoId: 'aaaaaaaaaaa', title: 'First', author: 'A', addedBy: 'Me', current: true, unplayable: false}
    ])
    expect(view.playback.trackId).toBe(view.tracks[0]?.id)
    expect(view.playback.playing).toBe(true)
    expect(view.playback.positionS).toBeCloseTo(3, 1)
    expect(view.playback.durationS).toBe(200)
    expect(view.net).toEqual({directPeers: 2, relaysOk: 4})
    expect(listener).toHaveBeenCalled()
  })

  it('never reports a position beyond the duration', async () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    await session.addLink('x')
    link.emit({t: 'status', status: playing('aaaaaaaaaaa', 0)})
    vi.advanceTimersByTime(4000)
    link.emit({t: 'status', status: {videoId: 'aaaaaaaaaaa', state: 'buffering', timeS: 0, durationS: 2}})
    expect(session.view().playback.positionS).toBe(2)
  })

  it('clamps and forwards the volume', () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    link.take()
    session.setVolume(130)
    expect(session.view().volume).toBe(100)
    session.setVolume(-5)
    expect(session.view().volume).toBe(0)
    expect(link.take()).toEqual([
      {t: 'volume', value: 100},
      {t: 'volume', value: 0}
    ])
  })
})

describe('room policy', () => {
  it('the creator claims the room when the engine is ready, once, with the remembered locks', () => {
    const {link, session} = setup({claim: true, initialLocks: {lockQueue: true, lockPlayback: false}})
    expect(session.view().policy).toBeUndefined()
    link.emit({t: 'ready'})
    const first = roomMessages(link.take())
    expect(first.map(m => m.type)).toEqual(['hello', 'policy'])
    expect(session.view().policy).toEqual({
      ownerName: 'Me',
      mine: true,
      lockQueue: true,
      lockPlayback: false,
      listed: 'none',
      canEditQueue: true,
      canControlPlayback: true
    })
    // El motor se reinicia: no se reclama de nuevo.
    link.emit({t: 'ready'})
    expect(roomMessages(link.take()).map(m => m.type)).toEqual(['hello'])
  })

  it('a joiner does not claim and sees the owner’s locks', () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    link.take()
    const owner = remotePeer('owner')
    owner.claimRoom()
    owner.setLocks({lockQueue: true})
    for (const o of owner.join()) link.emit({t: 'msg', msg: o.msg, via: 'direct'})
    const state = owner.receive({type: 'hello', from: 'me', name: 'Me', digest: 'x'}, 'direct')
    for (const o of state) link.emit({t: 'msg', msg: o.msg, via: 'direct'})
    expect(session.view().policy).toEqual({
      ownerName: 'OWNER',
      mine: false,
      lockQueue: true,
      lockPlayback: false,
      listed: 'none',
      canEditQueue: false,
      canControlPlayback: true
    })
    session.setLocks({lockQueue: false})
    expect(roomMessages(link.take()).map(m => m.type)).not.toContain('policy')
  })

  it('setLocks by the owner tells the room and reports the change', () => {
    const {link, session} = setup({claim: true})
    link.emit({t: 'ready'})
    link.take()
    const changed = vi.fn()
    session.onChange(changed)
    session.setLocks({lockPlayback: true})
    expect(roomMessages(link.take()).map(m => m.type)).toEqual(['policy'])
    expect(session.view().policy).toMatchObject({lockQueue: false, lockPlayback: true, mine: true})
    expect(changed).toHaveBeenCalled()
  })
})

describe('renaming', () => {
  it('rename trims, limits to 40 characters, tells the room and ignores empty names', () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    link.take()
    session.rename('  Luis  ')
    expect(session.view().me.name).toBe('Luis')
    expect(sends(link.take())).toEqual([['hello', true]])
    session.rename('x'.repeat(50))
    expect(session.view().me.name).toBe('x'.repeat(40))
    session.rename('   ')
    expect(session.view().me.name).toBe('x'.repeat(40))
    expect(sends(link.take())).toEqual([['hello', true]])
  })

  it('rename before the engine is ready still changes the name shown', () => {
    const {link, session} = setup()
    session.rename('Early')
    expect(session.view().me.name).toBe('Early')
    expect(link.take()).toEqual([])
  })
})

describe('chat', () => {
  const lines = (session: RoomSession) => session.view().chat.map(l => [l.kind, l.name, l.text, l.mine] as const)

  it('say trims, caps at 500 characters, ignores empty text and tells the room', () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    link.take()
    session.say('  hola  ')
    session.say('   ')
    session.say('y'.repeat(600))
    const sent = roomMessages(link.take())
    expect(sent.map(m => m.type)).toEqual(['chat', 'chat'])
    expect(sent[0]).toMatchObject({type: 'chat', from: 'me', name: 'Me', text: 'hola'})
    expect(sent[1]?.type === 'chat' ? sent[1].text.length : 0).toBe(500)
    expect(lines(session)).toEqual([
      ['message', 'Me', 'hola', true],
      ['message', 'Me', 'y'.repeat(500), true]
    ])
    expect(session.view().chat.every(l => l.at === Date.now())).toBe(true)
  })

  it('shows incoming chat with the sender name and falls back to the known peer name', () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    link.take()
    const other = remotePeer('other')
    for (const o of other.join()) link.emit({t: 'msg', msg: o.msg, via: 'relay'})
    link.emit({t: 'msg', msg: other.chatMessage('qué tal').msg, via: 'relay'})
    link.emit({t: 'msg', msg: {type: 'chat', from: 'other', name: '', id: 'other:77', text: 'sin nombre'}, via: 'relay'})
    link.emit({t: 'msg', msg: {type: 'chat', from: 'ghost', name: '', id: 'ghost:1', text: 'anónimo'}, via: 'relay'})
    expect(lines(session).filter(l => l[0] === 'message')).toEqual([
      ['message', 'OTHER', 'qué tal', false],
      ['message', 'OTHER', 'sin nombre', false],
      ['message', '', 'anónimo', false]
    ])
  })

  it('chimes once per new message from someone else, and only with the chat sound on', () => {
    let sound = true
    const {link, session} = setup({chatSound: () => sound})
    link.emit({t: 'ready'})
    link.take()
    const chimes = () => link.take().filter(m => m.t === 'chime').length
    const other = remotePeer('other')
    for (const o of other.join()) link.emit({t: 'msg', msg: o.msg, via: 'relay'})
    expect(chimes()).toBe(0)
    const hello = other.chatMessage('hola').msg
    link.emit({t: 'msg', msg: hello, via: 'relay'})
    // El mismo mensaje por la otra vía no vuelve a sonar.
    link.emit({t: 'msg', msg: hello, via: 'direct'})
    expect(chimes()).toBe(1)
    session.say('yo también')
    expect(chimes()).toBe(0)
    sound = false
    link.emit({t: 'msg', msg: other.chatMessage('¿me oyes?').msg, via: 'relay'})
    expect(chimes()).toBe(0)
    expect(lines(session).filter(l => l[0] === 'message')).toHaveLength(3)
  })

  it('writes «joined» before a newcomer’s first chat message', () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    vi.advanceTimersByTime(10_000)
    link.take()
    const other = remotePeer('other')
    link.emit({t: 'msg', msg: other.chatMessage('primero hablo').msg, via: 'relay'})
    expect(lines(session).map(l => l[0])).toEqual(['joined', 'message'])
  })

  it('drops a chat line repeated with the same sender and id', () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    vi.advanceTimersByTime(10_000)
    link.take()
    const other = remotePeer('other')
    const msg = other.chatMessage('una vez').msg
    link.emit({t: 'msg', msg, via: 'relay'})
    link.emit({t: 'msg', msg, via: 'direct'})
    expect(lines(session).filter(l => l[0] === 'message')).toHaveLength(1)
  })

  it('people already in the room when you enter are listed once, not announced one by one', () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    link.take()
    for (const id of ['ana', 'leo']) {
      for (const o of remotePeer(id).join()) link.emit({t: 'msg', msg: o.msg, via: 'direct'})
    }
    expect(lines(session)).toEqual([])
    vi.advanceTimersByTime(9_000)
    expect(lines(session)).toEqual([['present', '', 'ANA, LEO', false]])
    // Quien llega después del margen sí se anuncia.
    for (const o of remotePeer('zoe').join()) link.emit({t: 'msg', msg: o.msg, via: 'direct'})
    expect(lines(session).map(l => l[0])).toEqual(['present', 'joined'])
  })

  it('an empty room at entry writes no presence line', () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    vi.advanceTimersByTime(9_000)
    expect(lines(session)).toEqual([])
  })

  it('announces arrivals once they have a name, and departures', () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    vi.advanceTimersByTime(10_000)
    link.take()
    // Primero llega un ping (sin nombre): todavía no se anuncia nada.
    link.emit({t: 'msg', msg: {type: 'ping', from: 'other', to: 'me', t0: 1}, via: 'direct'})
    expect(lines(session)).toEqual([])
    const other = remotePeer('other')
    for (const o of other.join()) link.emit({t: 'msg', msg: o.msg, via: 'direct'})
    for (const o of other.heartbeat(false)) link.emit({t: 'msg', msg: o.msg, via: 'direct'})
    expect(lines(session)).toEqual([['joined', 'OTHER', '', false]])
    for (const o of other.leave()) link.emit({t: 'msg', msg: o.msg, via: 'direct'})
    expect(lines(session)).toEqual([
      ['joined', 'OTHER', '', false],
      ['left', 'OTHER', '', false]
    ])
    // Vuelve: se anuncia otra vez.
    for (const o of other.join()) link.emit({t: 'msg', msg: o.msg, via: 'direct'})
    expect(lines(session).map(l => l[0])).toEqual(['joined', 'left', 'joined'])
  })

  it('announces a peer that silently times out as left', () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    vi.advanceTimersByTime(10_000)
    link.take()
    const other = remotePeer('other')
    for (const o of other.join()) link.emit({t: 'msg', msg: o.msg, via: 'direct'})
    vi.advanceTimersByTime(40_000)
    expect(lines(session).map(l => l[0])).toEqual(['joined', 'left'])
  })

  it('say before the engine is ready does nothing (nothing could be sent)', () => {
    const {link, session} = setup()
    session.say('hola')
    expect(session.view().chat).toEqual([])
    expect(link.take()).toEqual([])
  })

  it('keeps only the last 200 lines', () => {
    const {link, session} = setup()
    link.emit({t: 'ready'})
    for (let i = 0; i < 230; i++) session.say(`m${i}`)
    const chat = session.view().chat
    expect(chat).toHaveLength(200)
    expect(chat[0]?.text).toBe('m30')
    expect(chat.at(-1)?.text).toBe('m229')
  })
})

describe('command/status feedback', () => {
  // Imita el ida y vuelta real por loopback: cada orden provoca un «status» ~1 ms después,
  // y YouTube aún no ha reaccionado (sigue en el estado anterior).
  function slowPlayer(link: FakeLink) {
    let real: PlayerStatus = NOTHING
    const original = link.send.bind(link)
    link.send = (msg: HostToEngine) => {
      original(msg)
      if (msg.t !== 'player') return
      if (msg.cmd.type === 'load') real = {videoId: msg.cmd.videoId, state: 'unstarted', timeS: 0, durationS: 0}
      const snapshot = real
      setTimeout(() => link.emit({t: 'status', status: snapshot}), 1)
    }
    return {
      becomes(status: PlayerStatus) {
        real = status
        link.emit({t: 'status', status})
      }
    }
  }
  const NOTHING: PlayerStatus = {videoId: null, state: 'unstarted', timeS: 0, durationS: 0}

  it('does not hammer the player while YouTube is still reacting to the last command', async () => {
    const {link, session} = setup()
    slowPlayer(link)
    let emits = 0
    session.onChange(() => (emits += 1))
    link.emit({t: 'ready'})
    await session.addLink('x')
    await vi.advanceTimersByTimeAsync(1000)
    // Carga y, al ver el vídeo sin arrancar, un único «play»; nada más hasta que el reproductor cambie.
    expect(commands(link.take()).map(c => c.type)).toEqual(['load', 'play'])
    expect(emits).toBeLessThan(20)
  })

  it('retries on the periodic check if the player still disagrees', async () => {
    const {link, session} = setup()
    slowPlayer(link)
    link.emit({t: 'ready'})
    await session.addLink('x')
    await vi.advanceTimersByTimeAsync(1000)
    link.take()
    await vi.advanceTimersByTimeAsync(5000)
    // Han pasado 6 s de sala y el reproductor sigue en 0: salto y «play», una sola vez.
    expect(commands(link.take()).map(c => c.type)).toEqual(['seek', 'play'])
  })

  it('reacts at once to a real change of state after a command', async () => {
    const {link, session} = setup()
    const player = slowPlayer(link)
    link.emit({t: 'ready'})
    await session.addLink('x')
    await vi.advanceTimersByTimeAsync(50)
    link.take()
    player.becomes({videoId: 'aaaaaaaaaaa', state: 'cued', timeS: 0, durationS: 200})
    expect(commands(link.take()).map(c => c.type)).toEqual(['play'])
  })

  it('still reacts at once to a user action right after a command', async () => {
    const {link, session} = setup()
    const player = slowPlayer(link)
    link.emit({t: 'ready'})
    await session.addLink('x')
    await vi.advanceTimersByTimeAsync(50)
    player.becomes(playing('aaaaaaaaaaa', 0.1))
    link.take()
    session.togglePlay()
    expect(commands(link.take())).toEqual([{type: 'pause'}])
  })
})
