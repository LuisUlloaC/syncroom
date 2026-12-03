import {StringDecoder} from 'node:string_decoder'
import type {Readable, Writable} from 'node:stream'

/** Un evento del protocolo de depuración de Chromium (CDP). */
export interface CdpEvent {
  method: string
  params: Record<string, unknown>
  sessionId?: string
}

/** Lo que el motor necesita de una conexión CDP (para poder probarlo sin navegador). */
export interface Cdp {
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T>
  onEvent(listener: (event: CdpEvent) => void): () => void
}

interface Pending {
  resolve: (result: Record<string, unknown>) => void
  reject: (error: Error) => void
}

/**
 * CDP sobre `--remote-debugging-pipe`: el navegador lee órdenes del descriptor 3 y escribe por el 4,
 * mensajes JSON terminados en un carácter nulo. Sin puerto TCP: nadie más del equipo puede
 * conectarse al motor.
 */
export class CdpPipe implements Cdp {
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private readonly listeners = new Set<(event: CdpEvent) => void>()
  private readonly decoder = new StringDecoder('utf8')
  private buffer = ''
  private closed: Error | undefined

  constructor(
    private readonly toBrowser: Writable,
    fromBrowser: Readable
  ) {
    fromBrowser.on('data', (chunk: Buffer) => this.receive(this.decoder.write(chunk)))
    fromBrowser.on('end', () => this.close(new Error('the browser closed the debugging pipe')))
    fromBrowser.on('error', error => this.close(error))
    // Escribir en un tubo roto emite «error»: sin este oyente tumbaría el host de extensiones.
    toBrowser.on('error', error => this.close(error))
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    if (this.closed !== undefined) return Promise.reject(this.closed)
    const id = this.nextId++
    const message = JSON.stringify(sessionId === undefined ? {id, method, params} : {id, method, params, sessionId})
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {resolve: resolve as (result: Record<string, unknown>) => void, reject})
      this.toBrowser.write(`${message}\0`)
    })
  }

  onEvent(listener: (event: CdpEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Rechaza lo pendiente y lo que se mande después. */
  close(reason: Error = new Error('debugging pipe closed')): void {
    if (this.closed !== undefined) return
    this.closed = reason
    for (const {reject} of this.pending.values()) reject(reason)
    this.pending.clear()
  }

  private receive(text: string): void {
    this.buffer += text
    let end: number
    while ((end = this.buffer.indexOf('\0')) >= 0) {
      const raw = this.buffer.slice(0, end)
      this.buffer = this.buffer.slice(end + 1)
      this.dispatch(raw)
    }
  }

  private dispatch(raw: string): void {
    let message: {id?: number; result?: Record<string, unknown>; error?: {message?: string}; method?: string; params?: Record<string, unknown>; sessionId?: string}
    try {
      message = JSON.parse(raw) as typeof message
    } catch {
      return
    }
    if (typeof message.id === 'number') {
      const waiting = this.pending.get(message.id)
      if (waiting === undefined) return
      this.pending.delete(message.id)
      if (message.error !== undefined) waiting.reject(new Error(message.error.message ?? 'CDP error'))
      else waiting.resolve(message.result ?? {})
      return
    }
    if (typeof message.method !== 'string') return
    const event: CdpEvent = {method: message.method, params: message.params ?? {}}
    if (message.sessionId !== undefined) event.sessionId = message.sessionId
    for (const listener of this.listeners) listener(event)
  }
}
