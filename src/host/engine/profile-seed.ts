import {execFile} from 'node:child_process'
import {writeFile} from 'node:fs/promises'
import {join} from 'node:path'

/**
 * Edge y Chrome en Windows, al arrancar con un perfil nuevo, miran si la contraseña de Windows está
 * vacía intentando iniciar sesión sin ella: Windows lo cuenta como contraseña fallada (suceso 4625,
 * proceso msedge.exe/chrome.exe). El motor estrena perfil en cada lanzamiento, así que cada sala
 * sumaba un fallo; con la política por defecto (10 fallos en 10 min → cuenta bloqueada 10 min) las
 * tandas de e2e bloquearon la cuenta del usuario 4 veces el 2026-12-02. Si «Local State» ya trae la
 * fecha del último cambio de contraseña, no lo comprueban: medido ese día con el contador de fallos
 * de la cuenta, en Edge y en Chrome (perfil nuevo sin esto: +1; con esto: +0).
 */

/** Microsegundos desde 1601 (FILETIME / 10) del último cambio, más 2 s; ver `lastChangedFromFileTime`. */
const COMMAND = '([long]((Get-LocalUser $env:USERNAME).PasswordLastSet.ToFileTimeUtc()/10) + 2000000).ToString()'
const TIMEOUT_MS = 10_000

/**
 * Lo que PowerShell imprimió, o undefined si no es un número. Va con 2 s de margen: Chromium solo
 * se salta la comprobación si lo guardado es >= «ahora - antigüedad», y la antigüedad viene en
 * segundos enteros, así que su cálculo cae hasta 1 s después del cambio real (él mismo guarda +1 s;
 * ver chrome/browser/password_manager/password_manager_util_win.cc). Sin margen fallaba 2 de cada 4.
 */
export function parseLastChanged(stdout: string): string | undefined {
  const value = stdout.trim()
  return /^\d+$/.test(value) && value !== '0' ? value : undefined
}

/** El «Local State» mínimo que hace saltarse la comprobación. */
export function localStateSeed(lastChanged: string): string {
  return JSON.stringify({password_manager: {os_password_blank: false, os_password_last_changed: lastChanged}})
}

export type RunPowerShell = (command: string) => Promise<string>

const runPowerShell: RunPowerShell = command =>
  new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {windowsHide: true, timeout: TIMEOUT_MS}, (error, stdout) =>
      error === null ? resolve(stdout) : reject(error)
    )
  })

/** Siembra perfiles de motor; pregunta a Windows una sola vez. */
export class ProfileSeeder {
  private lastChanged: Promise<string | undefined> | undefined

  constructor(
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly run: RunPowerShell = runPowerShell
  ) {}

  /**
   * Escribe «Local State» en la carpeta del perfil (que ya debe existir). Fuera de Windows no hace
   * falta; con cuenta de dominio o sin dato el navegador hace su comprobación como siempre.
   * Devuelve si sembró. Nunca rechaza.
   */
  async seed(profileDir: string): Promise<boolean> {
    if (this.platform !== 'win32') return false
    this.lastChanged ??= this.run(COMMAND).then(parseLastChanged, () => undefined)
    const lastChanged = await this.lastChanged
    if (lastChanged === undefined) return false
    try {
      await writeFile(join(profileDir, 'Local State'), localStateSeed(lastChanged))
      return true
    } catch {
      return false
    }
  }
}
