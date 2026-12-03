import {describe, expect, it} from 'vitest'
import type {Cdp, CdpEvent} from './cdp-pipe'
import {disguiseEngine, overrideFor, type BrowserIdentity} from './disguise'

const IDENTITY: BrowserIdentity = {
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0',
  platform: 'Win32',
  brands: [
    {brand: 'Chromium', version: '158'},
    {brand: 'Not.A/Brand', version: '24'},
    {brand: 'Microsoft Edge', version: '158'}
  ],
  fullVersionList: [
    {brand: 'Chromium', version: '158.0.8127.89'},
    {brand: 'Not.A/Brand', version: '24.0.0.0'},
    {brand: 'Microsoft Edge', version: '158.0.4370.45'}
  ],
  uaFullVersion: '158.0.4370.45',
  uaPlatform: 'Windows',
  platformVersion: '19.0.0',
  architecture: 'x86',
  model: '',
  mobile: false,
  bitness: '64',
  wow64: false,
  formFactors: ['Desktop']
}

const URLS = {blankUrl: 'http://localhost:5000/blank?t=abc', pageUrl: 'http://localhost:5000/?t=abc'}

describe('overrideFor', () => {
  it('only drops the headless product from the user agent and keeps the real client hints', () => {
    expect(overrideFor(IDENTITY)).toEqual({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0',
      platform: 'Win32',
      userAgentMetadata: {
        brands: IDENTITY.brands,
        fullVersionList: IDENTITY.fullVersionList,
        fullVersion: '158.0.4370.45',
        platform: 'Windows',
        platformVersion: '19.0.0',
        architecture: 'x86',
        model: '',
        mobile: false,
        bitness: '64',
        wow64: false,
        formFactors: ['Desktop']
      }
    })
  })

  it('leaves a user agent without the headless product as it is', () => {
    const regular = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36'
    expect(overrideFor({...IDENTITY, userAgent: regular}).userAgent).toBe(regular)
  })
})

/** Un navegador de mentira: responde a las órdenes y anota el orden en que llegan. */
class FakeBrowser implements Cdp {
  readonly calls: {method: string; params: Record<string, unknown>; sessionId?: string}[] = []
  private readonly listeners = new Set<(event: CdpEvent) => void>()
  identity: BrowserIdentity | null = IDENTITY
  failing = new Set<string>()
  silent = false

  send<T>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    this.calls.push(sessionId === undefined ? {method, params} : {method, params, sessionId})
    if (this.silent) return new Promise<T>(() => undefined)
    if (this.failing.has(`${method}@${sessionId ?? ''}`)) return Promise.reject(new Error(`${method} not available`))
    const answer = (value: unknown): Promise<T> => Promise.resolve(value as T)
    switch (method) {
      case 'Target.getTargets':
        return answer({targetInfos: [{targetId: 'B', type: 'browser'}, {targetId: 'T1', type: 'page'}]})
      case 'Target.attachToTarget':
        return answer({sessionId: 'P'})
      case 'Page.navigate':
        if (params.url === URLS.blankUrl) setImmediate(() => this.emit({method: 'Page.loadEventFired', params: {}, sessionId}))
        return answer({frameId: 'F'})
      case 'Runtime.evaluate':
        return answer({result: {value: this.identity}})
      default:
        return answer({})
    }
  }

  onEvent(listener: (event: CdpEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  emit(event: CdpEvent): void {
    for (const listener of [...this.listeners]) listener(event)
  }

  methods(sessionId: string): string[] {
    return this.calls.filter(call => call.sessionId === sessionId).map(call => call.method)
  }
}

const tick = (): Promise<void> => new Promise(done => setImmediate(done))

describe('disguiseEngine', () => {
  it('reads the identity on the blank page, disguises the page and only then goes to the engine page', async () => {
    const browser = new FakeBrowser()
    await expect(disguiseEngine(browser, URLS)).resolves.toBe(overrideFor(IDENTITY).userAgent)
    expect(browser.methods('P')).toEqual([
      'Page.enable',
      'Page.navigate',
      'Runtime.evaluate',
      'Emulation.setUserAgentOverride',
      'Target.setAutoAttach',
      'Runtime.runIfWaitingForDebugger',
      'Page.disable',
      'Page.navigate'
    ])
    const navigations = browser.calls.filter(call => call.method === 'Page.navigate').map(call => call.params.url)
    expect(navigations).toEqual([URLS.blankUrl, URLS.pageUrl])
    expect(browser.calls.find(call => call.method === 'Emulation.setUserAgentOverride')?.params).toEqual(overrideFor(IDENTITY))
    expect(browser.calls.find(call => call.method === 'Target.setAutoAttach')?.params).toEqual({autoAttach: true, waitForDebuggerOnStart: true, flatten: true})
  })

  it('disguises every target that opens later (the YouTube iframe) and lets it run', async () => {
    const browser = new FakeBrowser()
    await disguiseEngine(browser, URLS)
    browser.emit({method: 'Target.attachedToTarget', params: {sessionId: 'IFRAME', targetInfo: {type: 'iframe'}}, sessionId: 'P'})
    await tick()
    await tick()
    expect(browser.methods('IFRAME')).toEqual(['Emulation.setUserAgentOverride', 'Target.setAutoAttach', 'Runtime.runIfWaitingForDebugger'])
  })

  it('uses Network for targets without Emulation (workers) and always lets them run', async () => {
    const browser = new FakeBrowser()
    await disguiseEngine(browser, URLS)
    browser.failing.add('Emulation.setUserAgentOverride@W')
    browser.failing.add('Target.setAutoAttach@W')
    browser.emit({method: 'Target.attachedToTarget', params: {sessionId: 'W', targetInfo: {type: 'worker'}}})
    for (let i = 0; i < 5; i++) await tick()
    expect(browser.methods('W')).toEqual(['Emulation.setUserAgentOverride', 'Network.setUserAgentOverride', 'Target.setAutoAttach', 'Runtime.runIfWaitingForDebugger'])
  })

  it('fails without going to the engine page when the browser has no client hints', async () => {
    const browser = new FakeBrowser()
    browser.identity = null
    await expect(disguiseEngine(browser, URLS)).rejects.toThrow('client hints')
    expect(browser.calls.filter(call => call.method === 'Page.navigate').map(call => call.params.url)).toEqual([URLS.blankUrl])
  })

  it('gives up when the browser does not answer in time', async () => {
    const browser = new FakeBrowser()
    browser.silent = true
    await expect(disguiseEngine(browser, URLS, 50)).rejects.toThrow('no answer from the browser in 50 ms')
  })
})
