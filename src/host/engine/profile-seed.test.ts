import {mkdtemp, readFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, describe, expect, it, vi} from 'vitest'
import {ProfileSeeder, localStateSeed, parseLastChanged} from './profile-seed'

describe('parseLastChanged', () => {
  it('takes the number PowerShell printed', () => {
    expect(parseLastChanged('13410091234567890\r\n')).toBe('13410091234567890')
  })

  it('rejects anything else (no local account, error text, never changed)', () => {
    expect(parseLastChanged('')).toBeUndefined()
    expect(parseLastChanged('Get-LocalUser : User not found')).toBeUndefined()
    expect(parseLastChanged('0')).toBeUndefined()
  })
})

describe('localStateSeed', () => {
  it('tells Chromium the password is not blank and when it last changed', () => {
    expect(JSON.parse(localStateSeed('123'))).toEqual({password_manager: {os_password_blank: false, os_password_last_changed: '123'}})
  })
})

describe('ProfileSeeder', () => {
  const dirs: string[] = []
  const profile = async (): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), 'syncroom-seed-'))
    dirs.push(dir)
    return dir
  }
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map(dir => rm(dir, {recursive: true, force: true})))
  })

  it('writes Local State on Windows and asks Windows only once', async () => {
    const run = vi.fn(async () => '13410091234567890\r\n')
    const seeder = new ProfileSeeder('win32', run)
    const first = await profile()
    const second = await profile()
    expect(await seeder.seed(first)).toBe(true)
    expect(await seeder.seed(second)).toBe(true)
    expect(run).toHaveBeenCalledTimes(1)
    expect(JSON.parse(await readFile(join(second, 'Local State'), 'utf8'))).toEqual(JSON.parse(localStateSeed('13410091234567890')))
  })

  it('does nothing outside Windows', async () => {
    const run = vi.fn(async () => '1')
    expect(await new ProfileSeeder('linux', run).seed(await profile())).toBe(false)
    expect(run).not.toHaveBeenCalled()
  })

  it('leaves the profile alone when Windows gives no date', async () => {
    const dir = await profile()
    expect(await new ProfileSeeder('win32', async () => Promise.reject(new Error('no LocalAccounts module'))).seed(dir)).toBe(false)
    await expect(readFile(join(dir, 'Local State'), 'utf8')).rejects.toThrow()
  })

  it('does not throw when the folder cannot be written', async () => {
    expect(await new ProfileSeeder('win32', async () => '123').seed(join(tmpdir(), 'syncroom-missing', 'deeper'))).toBe(false)
  })
})
