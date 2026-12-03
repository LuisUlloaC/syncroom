import type {Cdp} from './cdp-pipe'

/**
 * Por qué existe esto (medido el 2026-12-03 con Edge y Chrome 158 en Windows): YouTube corta la
 * reproducción con el error 5 a los ~47 s de vídeo en el navegador oculto, también en una página
 * youtube.com/watch normal y fuera de SyncRoom (4 de 4 en Chrome y Edge). El modo oculto se delata
 * en el UA («HeadlessChrome/…»). Cambiarlo con `--user-agent` no sirve:
 * con ese parámetro Chromium vacía las client hints de alta entropía (Sec-CH-UA-Full-Version-List,
 * arquitectura, bits, versión de la plataforma) y la identidad deja de cuadrar. Con el UA cambiado
 * por CDP junto con sus client hints reales y sin la marca de automatización, YouTube deja de cortar
 * (8 de 8 pasan de 80 s; la pantalla de 800×600 del modo oculto no influye).
 */

export interface Brand {
  brand: string
  version: string
}

/** Lo que el navegador dice de sí mismo, leído en una página segura (las client hints lo exigen). */
export interface BrowserIdentity {
  userAgent: string
  /** `navigator.platform`. */
  platform: string
  brands: Brand[]
  fullVersionList: Brand[]
  uaFullVersion: string
  /** `navigator.userAgentData.platform`: «Windows», «macOS», «Linux». */
  uaPlatform: string
  platformVersion: string
  architecture: string
  model: string
  mobile: boolean
  bitness: string
  wow64: boolean
  formFactors: string[]
}

/** Parámetros de `Emulation.setUserAgentOverride`. */
export interface UserAgentOverride {
  userAgent: string
  platform: string
  userAgentMetadata: {
    brands: Brand[]
    fullVersionList: Brand[]
    fullVersion: string
    platform: string
    platformVersion: string
    architecture: string
    model: string
    mobile: boolean
    bitness: string
    wow64: boolean
    formFactors: string[]
  }
}

/** La misma identidad sin rastro del modo oculto: solo cambia el producto del UA. */
export function overrideFor(identity: BrowserIdentity): UserAgentOverride {
  return {
    userAgent: identity.userAgent.replaceAll('HeadlessChrome/', 'Chrome/'),
    platform: identity.platform,
    userAgentMetadata: {
      brands: identity.brands,
      fullVersionList: identity.fullVersionList,
      fullVersion: identity.uaFullVersion,
      platform: identity.uaPlatform,
      platformVersion: identity.platformVersion,
      architecture: identity.architecture,
      model: identity.model,
      mobile: identity.mobile,
      bitness: identity.bitness,
      wow64: identity.wow64,
      formFactors: identity.formFactors
    }
  }
}

const IDENTITY_SCRIPT = `(async () => {
  const data = navigator.userAgentData
  if (!data) return null
  const high = await data.getHighEntropyValues(['architecture', 'bitness', 'fullVersionList', 'model', 'platformVersion', 'uaFullVersion', 'wow64', 'formFactors'])
  return {
    userAgent: navigator.userAgent, platform: navigator.platform, brands: data.brands, mobile: data.mobile, uaPlatform: data.platform,
    fullVersionList: high.fullVersionList ?? [], uaFullVersion: high.uaFullVersion ?? '', platformVersion: high.platformVersion ?? '',
    architecture: high.architecture ?? '', model: high.model ?? '', bitness: high.bitness ?? '', wow64: high.wow64 ?? false, formFactors: high.formFactors ?? []
  }
})()`

export interface DisguiseUrls {
  /** Página vacía del puente: localhost cuenta como contexto seguro y da las client hints. */
  blankUrl: string
  /** La página del motor, a la que se va una vez disfrazado. */
  pageUrl: string
}

const DEFAULT_TIMEOUT_MS = 10_000

/**
 * Disfraza el motor oculto, que arranca en about:blank, y lo lleva a su página. Cada destino que
 * se abra después (el iframe de YouTube corre en otro proceso, sus workers) nace en pausa, recibe
 * el mismo UA y luego sigue. Devuelve el UA que queda, para el registro. Si algo falla o tarda
 * más de `timeoutMs`, rechaza: el motor sigue en about:blank y hay que lanzarlo sin disfraz.
 */
export async function disguiseEngine(cdp: Cdp, urls: DisguiseUrls, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer from the browser in ${timeoutMs} ms`)), timeoutMs)
  })
  try {
    return await Promise.race([disguise(cdp, urls), timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function disguise(cdp: Cdp, urls: DisguiseUrls): Promise<string> {
  const {targetInfos} = await cdp.send<{targetInfos: {targetId: string; type: string}[]}>('Target.getTargets')
  const page = targetInfos.find(target => target.type === 'page')
  if (page === undefined) throw new Error('the browser has no page')
  const {sessionId} = await cdp.send<{sessionId: string}>('Target.attachToTarget', {targetId: page.targetId, flatten: true})

  await cdp.send('Page.enable', {}, sessionId)
  const loaded = new Promise<void>(resolve => {
    const off = cdp.onEvent(event => {
      if (event.method === 'Page.loadEventFired' && event.sessionId === sessionId) {
        off()
        resolve()
      }
    })
  })
  await cdp.send('Page.navigate', {url: urls.blankUrl}, sessionId)
  await loaded
  const {result} = await cdp.send<{result: {value?: BrowserIdentity | null}}>(
    'Runtime.evaluate',
    {expression: IDENTITY_SCRIPT, awaitPromise: true, returnByValue: true},
    sessionId
  )
  if (result.value === undefined || result.value === null) throw new Error('the browser does not report its client hints')
  const override = overrideFor(result.value)

  const prepare = async (target: string): Promise<void> => {
    // Los workers no tienen Emulation; Network sí. Lo que no se pueda, se queda como está.
    await cdp.send('Emulation.setUserAgentOverride', {...override}, target).catch(() =>
      cdp.send('Network.setUserAgentOverride', {...override}, target).catch(() => undefined)
    )
    await cdp.send('Target.setAutoAttach', {autoAttach: true, waitForDebuggerOnStart: true, flatten: true}, target).catch(() => undefined)
    // Sin esto el destino se queda en pausa para siempre.
    await cdp.send('Runtime.runIfWaitingForDebugger', {}, target).catch(() => undefined)
  }
  cdp.onEvent(event => {
    if (event.method !== 'Target.attachedToTarget') return
    const child = event.params.sessionId
    if (typeof child === 'string') void prepare(child)
  })
  await prepare(sessionId)
  await cdp.send('Page.disable', {}, sessionId)
  await cdp.send('Page.navigate', {url: urls.pageUrl}, sessionId)
  return override.userAgent
}
