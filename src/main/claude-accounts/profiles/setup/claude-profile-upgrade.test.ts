import fs, {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { createHash } from 'node:crypto'
import { open, rename, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import * as configLock from '../../../claude/configuration/claude-global-config-lock'
import { provisionClaudeProfile } from './claude-profile-provisioning'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs.promises>()
  return {
    ...actual,
    open: vi.fn(actual.open),
    stat: vi.fn(actual.stat),
    rename: vi.fn(actual.rename)
  }
})

let root: string | undefined

afterEach(() => {
  vi.restoreAllMocks()
  if (root) {
    rmSync(root, { recursive: true, force: true })
  }
})

function profileFixture() {
  root = mkdtempSync(join(tmpdir(), 'orca-claude-copy-'))
  const userHome = join(root, 'home')
  const defaultHome = join(userHome, '.claude')
  const profileHome = join(root, 'profile', 'config')
  mkdirSync(defaultHome, { recursive: true })
  mkdirSync(profileHome, { recursive: true })
  return { userHome, defaultHome, profileHome }
}

it('retires proven provider copies once without rewriting account edits or the personal home', async () => {
  const fixture = { ...profileFixture(), firstSetup: false }
  const { defaultHome, profileHome } = fixture
  const server = { command: 'tool', headers: { Authorization: 'personal' } }
  const own = { ...server, command: 'my-tool' }
  const env = {
    ANTHROPIC_BASE_URL: 'personal',
    Anthropic_Auth_Token: 'token',
    AWS_PROFILE: 'shared'
  }
  const prefs = {
    model: 'account',
    theme: 'dark',
    permissions: { allow: ['Read'] },
    hooks: { Stop: [] }
  }
  const source = { apiKeyHelper: 'personal', env, mcpServers: { tool: server, other: server } }
  const state = {
    mcpServers: { tool: server },
    projects: { repo: { mcpServers: { tool: server } } }
  }
  const settings = join(profileHome, 'settings.json')
  const local = 'settings.local.json'
  const legacy = '.config.json'
  for (const [name, value] of Object.entries({
    'settings.json': source,
    [local]: { env },
    [legacy]: state
  })) {
    for (const dir of [defaultHome, profileHome]) {
      writeFileSync(join(dir, name), JSON.stringify(value))
    }
  }
  writeFileSync(
    settings,
    JSON.stringify({
      ...source,
      ...prefs,
      env: { ...env, COLOR: 'own' },
      mcpServers: { tool: server, other: own }
    })
  )
  writeFileSync(join(profileHome, '.claude.json'), JSON.stringify(state))
  const snapshot = (dir: string) =>
    readdirSync(dir).map((name) => {
      const file = join(dir, name)
      const entry = fs.statSync(file, { bigint: true })
      return [name, entry.ino, entry.ctimeNs, entry.isFile() ? readFileSync(file, 'utf8') : null]
    })
  const personal = snapshot(defaultHome)
  expect((await provisionClaudeProfile(fixture)).warnings).toEqual([])
  expect(readdirSync(profileHome).sort()).toEqual(['.claude.json', 'settings.json'])
  expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({
    ...prefs,
    env: { COLOR: 'own' },
    mcpServers: { tool: { command: 'tool' }, other: own }
  })
  const cleaned = { mcpServers: { tool: { command: 'tool' } } }
  expect(JSON.parse(readFileSync(join(profileHome, '.claude.json'), 'utf8'))).toEqual({
    ...cleaned,
    projects: { repo: cleaned }
  })
  const managed = () => [snapshot(profileHome), snapshot(join(profileHome, '..'))]
  const after = managed()
  expect((await provisionClaudeProfile(fixture)).warnings).toEqual([])
  expect(managed()).toEqual(after)
  writeFileSync(settings, JSON.stringify(source))
  await provisionClaudeProfile(fixture)
  expect(readFileSync(settings, 'utf8')).toBe(JSON.stringify(source))
  expect(snapshot(defaultHome)).toEqual(personal)
})

it('keeps divergent local files and per-account provider settings byte for byte', async () => {
  const fixture = { ...profileFixture(), firstSetup: false }
  const personal = {
    apiKeyHelper: 'personal',
    env: { ANTHROPIC_BASE_URL: 'personal' },
    theme: 'light'
  }
  const account = JSON.stringify({
    apiKeyHelper: 'own',
    env: { ANTHROPIC_BASE_URL: 'own' },
    theme: 'dark'
  })
  const names = ['settings.json', 'settings.local.json', '.config.json']
  for (const name of names) {
    writeFileSync(join(fixture.defaultHome, name), JSON.stringify(personal))
    writeFileSync(join(fixture.profileHome, name), account)
  }
  for (let i = 0; i < 2; i++) {
    expect((await provisionClaudeProfile(fixture)).warnings).toEqual([])
    for (const name of names) {
      expect(readFileSync(join(fixture.profileHome, name), 'utf8')).toBe(account)
    }
  }
})

it.skipIf(process.platform === 'win32')(
  'never edits a personal file through a managed link',
  async () => {
    const fixture = { ...profileFixture(), firstSetup: false }
    const text = '{"apiKeyHelper":"personal"}'
    for (const name of ['settings.json', 'settings.local.json', '.config.json']) {
      const source = join(fixture.defaultHome, name)
      writeFileSync(source, text)
      const target = join(fixture.profileHome, name)
      if (name !== '.config.json') {
        linkSync(source, target)
      } else {
        symlinkSync(source, target)
      }
    }
    const before = profileSnapshot(fixture.profileHome)
    await provisionClaudeProfile(fixture)
    await provisionClaudeProfile(fixture)
    expect(profileSnapshot(fixture.profileHome)).toEqual(before)
    for (const name of readdirSync(fixture.defaultHome)) {
      expect(readFileSync(join(fixture.defaultHome, name), 'utf8')).toBe(text)
    }
  }
)

it('leaves a managed copy intact on EIO and retries once provenance is readable', async () => {
  const fixture = { ...profileFixture(), firstSetup: false }
  const source = join(fixture.defaultHome, 'settings.json')
  const target = join(fixture.profileHome, 'settings.json')
  const text = '{"apiKeyHelper":"personal"}'
  writeFileSync(source, text)
  writeFileSync(target, text)
  const local = join(fixture.profileHome, 'settings.local.json')
  writeFileSync(join(fixture.defaultHome, 'settings.local.json'), text)
  writeFileSync(local, text)
  await vi.mocked(stat).withImplementation(
    (path, options) => {
      if (path === source) {
        throw Object.assign(new Error('I/O error'), { code: 'EIO' })
      }
      return fs.promises.stat(path, options)
    },
    async () => {
      expect((await provisionClaudeProfile(fixture)).surfaces['settings.json']).toBe('failed')
      expect(readFileSync(target, 'utf8')).toBe(text)
    }
  )
  expect(fs.existsSync(local)).toBe(false)
  writeFileSync(local, text)
  await provisionClaudeProfile(fixture)
  expect(readFileSync(local, 'utf8')).toBe(text)
  expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({})
})

function profileSnapshot(dir: string) {
  return readdirSync(dir)
    .sort()
    .map((name) => {
      const file = join(dir, name)
      const { ino, nlink, ctimeNs } = fs.lstatSync(file, { bigint: true })
      return [
        name,
        ino,
        nlink,
        ctimeNs,
        fs.lstatSync(file).isFile() ? readFileSync(file, 'utf8') : null
      ]
    })
}

function upgrade(name = 'settings.json') {
  const fixture = { ...profileFixture(), firstSetup: false }
  const account = join(fixture.profileHome, '..')
  const target = join(fixture.profileHome, name)
  const source = join(fixture.defaultHome, name)
  const record = join(account, name.replace('.json', '-sync.json'))
  const run = () => provisionClaudeProfile(fixture)
  const repeat = async () => {
    const snapshot = () => [profileSnapshot(account), profileSnapshot(fixture.profileHome)]
    const before = snapshot()
    expect((await run()).warnings).toEqual([])
    expect(snapshot()).toEqual(before)
  }
  return { ...fixture, target, source, record, run, repeat }
}

function syncDigests(settings: Record<string, unknown>) {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(settings).map(([key, value]) => [
        key,
        createHash('sha256').update(JSON.stringify(value)).digest('hex')
      ])
    )
  )
}

it.skipIf(process.platform === 'win32').each(['source', 'record'])(
  'leaves account preferences untouched across repeated setup with a linked %s',
  async (kind) => {
    const { source, target, record, userHome, run, repeat } = upgrade()
    const prefs = JSON.stringify({ model: 'custom', hooks: { Stop: [] } })
    writeFileSync(target, prefs)
    const personal = kind === 'source' ? join(userHome, 'prefs') : source
    writeFileSync(personal, '{"model":"default"}')
    if (kind === 'source') {
      symlinkSync(personal, source)
    } else {
      symlinkSync(record, record)
    }
    expect((await run()).warnings).toEqual([])
    await repeat()
    expect(readFileSync(target, 'utf8')).toBe(prefs)
  }
)

it('applies pending shared additions, edits and removals before advancing the record', async () => {
  const { source, target, record, run, repeat } = upgrade()
  const prior = { theme: 'light', effort: 'low' }
  const own = { model: 'custom', hooks: { Stop: [] } }
  const next = { theme: 'dark', permissions: { allow: ['Read'] } }
  writeFileSync(record, syncDigests(prior))
  writeFileSync(target, JSON.stringify({ ...prior, ...own, apiKeyHelper: 'old' }), { mode: 0o600 })
  writeFileSync(source, JSON.stringify({ ...next, apiKeyHelper: 'old' }), { mode: 0o644 })
  expect((await run()).warnings).toEqual([])
  expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ ...next, ...own })
  expect(readFileSync(record, 'utf8').trim()).toBe(syncDigests(next))
  if (process.platform !== 'win32') {
    expect(fs.statSync(target).mode & 0o777).toBe(0o600)
  }
  await repeat()
})

it.each(['absent', 'changed'])(
  'does not retire credentials on historical hashes when personal settings are %s',
  async (kind) => {
    const { source, target, record, run, repeat } = upgrade()
    const settings = (value: string) => ({
      env: { ANTHROPIC_BASE_URL: value },
      apiKeyHelper: value,
      mcpServers: { tool: { command: 'tool', headers: { Authorization: value } } }
    })
    writeFileSync(record, syncDigests(settings('old')))
    writeFileSync(target, JSON.stringify(settings('old')))
    if (kind === 'changed') {
      writeFileSync(source, JSON.stringify(settings('new')))
    }
    expect((await run()).warnings).toEqual([])
    await repeat()
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual(settings('old'))
  }
)

it('retries a failed legacy lookup without using the fallback state', async () => {
  const { defaultHome, profileHome, userHome, run } = upgrade()
  const personal = join(defaultHome, '.config.json')
  const managed = join(profileHome, '.config.json')
  const primary = join(profileHome, '.claude.json')
  for (const path of [personal, managed, primary, join(userHome, '.claude.json')]) {
    writeFileSync(path, '{"apiKeyHelper":"old"}')
  }
  await vi.mocked(stat).withImplementation(
    (path, options) => {
      if (path === personal) {
        throw Object.assign(new Error('I/O error'), { code: 'EIO' })
      }
      return fs.promises.stat(path, options)
    },
    async () => {
      expect((await run()).surfaces['.claude.json']).toBe('failed')
      expect(fs.existsSync(managed)).toBe(true)
      expect(readFileSync(primary, 'utf8')).toContain('old')
    }
  )
  expect((await run()).warnings).toEqual([])
  expect(fs.existsSync(managed)).toBe(false)
  expect(JSON.parse(readFileSync(primary, 'utf8'))).toEqual({})
})

it('validates the selected state before retiring an exact copy', async () => {
  const { defaultHome, profileHome, run } = upgrade()
  const invalid = '{"env":{"ANTHROPIC_BASE_URL":42}}'
  for (const home of [defaultHome, profileHome]) {
    writeFileSync(join(home, '.config.json'), invalid)
  }
  expect((await run()).surfaces['.claude.json']).toBe('failed')
  expect(readFileSync(join(profileHome, '.config.json'), 'utf8')).toBe(invalid)
})

it('recovers a held local file even after its personal source disappears', async () => {
  const { profileHome, run } = upgrade()
  const local = join(profileHome, 'settings.local.json')
  writeFileSync(`${local}.orca-publishing`, '{"apiKeyHelper":"own"}')
  await Promise.all([run(), run()])
  expect(readFileSync(local, 'utf8')).toBe('{"apiKeyHelper":"own"}')
  expect(fs.existsSync(`${local}.orca-publishing`)).toBe(false)
})

it.skipIf(process.platform === 'win32')(
  'never publishes into personal state through a swapped target',
  async () => {
    const { profileHome, userHome, run } = upgrade()
    const personal = join(userHome, '.claude.json')
    const managed = join(profileHome, '.claude.json')
    for (const file of [personal, managed]) {
      writeFileSync(file, '{"env":{"ANTHROPIC_BASE_URL":"old"}}')
    }
    const before = profileSnapshot(userHome)
    await vi.mocked(rename).withImplementation(
      async (from, to) => {
        if (from === managed) {
          rmSync(managed)
          symlinkSync(personal, managed)
        }
        await fs.promises.rename(from, to)
      },
      async () => {
        expect((await run()).surfaces['.claude.json']).toBe('failed')
      }
    )
    expect(profileSnapshot(userHome)).toEqual(before)
    expect(fs.readlinkSync(managed)).toBe(personal)
  }
)

it.each(['during publication', 'after publication'])(
  'keeps a new account save %s on retry',
  async (when) => {
    const { source, target, record, run, repeat } = upgrade()
    const initial = '{"apiKeyHelper":"old"}'
    const edit = '{"apiKeyHelper":"old","model":"custom"}'
    writeFileSync(source, initial)
    writeFileSync(target, initial)
    await vi.mocked(rename).withImplementation(
      async (from, to) => {
        if (from === target && when === 'during publication') {
          writeFileSync(target, edit)
        }
        if (
          String(to).endsWith('settings.json.provider-cleanup-v1') &&
          when === 'after publication'
        ) {
          throw new Error('interrupted')
        }
        await fs.promises.rename(from, to)
      },
      async () => {
        expect((await run()).surfaces['settings.json']).toBe('failed')
      }
    )
    if (when === 'after publication') {
      expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({})
      writeFileSync(target, edit)
    } else {
      expect(fs.existsSync(record)).toBe(false)
    }
    expect((await run()).warnings).toEqual([])
    await repeat()
    expect(readFileSync(target, 'utf8')).toBe(edit)
  }
)

it.skipIf(process.platform === 'win32')(
  'does not use the primary file while legacy state loops',
  async () => {
    const { defaultHome, userHome, profileHome, run } = upgrade()
    const legacy = join(defaultHome, '.config.json')
    symlinkSync(legacy, legacy)
    const managed = join(profileHome, '.claude.json')
    const text = '{"apiKeyHelper":"old"}'
    writeFileSync(managed, text)
    writeFileSync(join(userHome, '.claude.json'), text)
    expect((await run()).surfaces['.claude.json']).toBe('failed')
    expect(readFileSync(managed, 'utf8')).toBe(text)
    rmSync(legacy)
    expect((await run()).warnings).toEqual([])
    expect(JSON.parse(readFileSync(managed, 'utf8'))).toEqual({})
  }
)

it('refuses cleanup if the personal value changes while the target is held', async () => {
  const { source, target, run } = upgrade()
  const text = '{"apiKeyHelper":"old"}'
  writeFileSync(source, text)
  writeFileSync(target, text)
  await vi.mocked(rename).withImplementation(
    async (from, to) => {
      await fs.promises.rename(from, to)
      if (from === target) {
        writeFileSync(source, '{"apiKeyHelper":"new"}')
      }
    },
    async () => {
      expect((await run()).surfaces['settings.json']).toBe('failed')
    }
  )
  expect(readFileSync(target, 'utf8')).toBe(text)
})

it('removes a shared local permission and keeps the account hook across launches', async () => {
  const { source, target, record, run, repeat } = upgrade('settings.local.json')
  const prior = { permissions: { allow: ['Read'] } }
  const own = { hooks: { Stop: [] } }
  writeFileSync(record, syncDigests(prior))
  writeFileSync(target, JSON.stringify({ ...prior, ...own }))
  writeFileSync(source, '{}')
  expect((await run()).warnings).toEqual([])
  expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual(own)
  expect(readFileSync(record, 'utf8').trim()).toBe('{}')
  await repeat()
})

it.each(['light', 'dark'])(
  'keeps a later account edit after a failed record write from %s',
  async (theme) => {
    const { source, target, record, run, repeat } = upgrade()
    const prior = { theme: 'light' }
    const next = { theme: 'dark' }
    writeFileSync(record, syncDigests(prior))
    writeFileSync(target, JSON.stringify({ theme }))
    writeFileSync(source, JSON.stringify(next))
    await vi.mocked(rename).withImplementation(
      async (from, to) => {
        if (from === record) {
          throw new Error('interrupted')
        }
        await fs.promises.rename(from, to)
      },
      async () => {
        expect((await run()).surfaces['settings.json']).toBe('failed')
      }
    )
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual(next)
    expect(readFileSync(record, 'utf8')).toBe(syncDigests(prior))
    writeFileSync(target, '{"theme":"custom"}')
    expect((await run()).warnings).toEqual([])
    expect(readFileSync(target, 'utf8')).toBe('{"theme":"custom"}')
    expect(readFileSync(record, 'utf8').trim()).toBe(syncDigests(next))
    await repeat()
  }
)

it('keeps legacy state when the unchanged primary disappears at lock entry', async () => {
  const { defaultHome, profileHome, run } = upgrade()
  const legacy = join(profileHome, '.config.json')
  const primary = join(profileHome, '.claude.json')
  const text = '{"theme":"dark"}'
  for (const file of [legacy, primary, join(defaultHome, '.config.json')]) {
    writeFileSync(file, text)
  }
  const lock = configLock.withClaudeGlobalConfigLock
  vi.spyOn(configLock, 'withClaudeGlobalConfigLock').mockImplementationOnce((file, edit) =>
    lock(file, async () => {
      rmSync(primary)
      return edit()
    })
  )
  expect((await run()).surfaces['.claude.json']).toBe('failed')
  expect(fs.existsSync(primary)).toBe(false)
  expect(readFileSync(legacy, 'utf8')).toBe(text)
})

it('restores an in-place account save through an open descriptor during the source reread', async () => {
  const { source, target, run } = upgrade()
  const text = '{"apiKeyHelper":"old"}'
  writeFileSync(source, text)
  writeFileSync(target, text)
  const fd = fs.openSync(target, 'r+')
  const edit = '{"apiKeyHelper":"custom"}'
  try {
    await vi.mocked(open).withImplementation(
      async (file, options) => {
        if (file === source && !fs.existsSync(target)) {
          writeFileSync(fd, edit)
        }
        return fs.promises.open(file, options)
      },
      async () => {
        expect((await run()).warnings).toContainEqual(
          expect.objectContaining({ surface: 'settings.json', code: 'locked' })
        )
      }
    )
  } finally {
    fs.closeSync(fd)
  }
  expect(readFileSync(target, 'utf8')).toBe(edit)
})

it('leaves settings untouched when staging the pending baseline fails', async () => {
  const { source, target, record, run, repeat } = upgrade()
  const prior = { theme: 'light' }
  const next = { theme: 'dark' }
  writeFileSync(record, syncDigests(prior))
  writeFileSync(target, JSON.stringify(prior))
  writeFileSync(source, JSON.stringify(next))
  const before = fs.statSync(target, { bigint: true })
  await vi.mocked(rename).withImplementation(
    async (from, to) => {
      if (String(to).endsWith('settings.json.provider-cleanup-v1.pending')) {
        throw Object.assign(new Error('interrupted'), { code: 'EIO' })
      }
      await fs.promises.rename(from, to)
    },
    async () => {
      expect((await run()).surfaces['settings.json']).toBe('failed')
    }
  )
  expect(fs.statSync(target, { bigint: true }).ctimeNs).toBe(before.ctimeNs)
  expect(readFileSync(target, 'utf8')).toBe(JSON.stringify(prior))
  expect(readFileSync(record, 'utf8')).toBe(syncDigests(prior))
  expect((await run()).warnings).toEqual([])
  expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual(next)
  expect(readFileSync(record, 'utf8').trim()).toBe(syncDigests(next))
  await repeat()
})

it.each(['record', 'record then target', 'touch', 'edit', 'edit after failed rollback'])(
  'removes newly shared Read on retry after rename failure (%s)',
  async (failure) => {
    const { source, target, record, run, repeat } = upgrade('settings.local.json')
    const prior = { theme: 'light' }
    const shared = { theme: 'dark', permissions: { allow: ['Read'] } }
    const own = { hooks: { Stop: [] } }
    const next = { theme: 'dark' }
    writeFileSync(record, syncDigests(prior))
    writeFileSync(target, JSON.stringify({ ...prior, ...own }))
    writeFileSync(source, JSON.stringify(shared))
    let rejected = false
    const failRename = (file: string) =>
      vi.mocked(rename).withImplementation(
        async (from, to) => {
          if (
            rejected &&
            failure === 'edit after failed rollback' &&
            String(to).endsWith('.pending')
          ) {
            throw new Error('rollback interrupted')
          }
          if (from === file) {
            rejected = file === target
            throw new Error('interrupted')
          }
          await fs.promises.rename(from, to)
        },
        async () => {
          expect((await run()).surfaces['settings.local.json']).toBe('failed')
        }
      )
    await failRename(record)
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ ...shared, ...own })
    expect(readFileSync(record, 'utf8')).toBe(syncDigests(prior))
    writeFileSync(source, JSON.stringify(next))
    const edit = failure.startsWith('edit')
    if (failure !== 'record') {
      await failRename(target)
      const pending = join(target, '..', '..', 'settings.local.json.provider-cleanup-v1.pending')
      const [, , applied, planned] = readFileSync(pending, 'utf8').split('\n')
      expect(applied).toBe(syncDigests(shared))
      expect(Boolean(planned)).toBe(failure === 'edit after failed rollback')
      expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ ...shared, ...own })
      if (edit) {
        writeFileSync(target, JSON.stringify({ ...shared, ...own, theme: 'custom' }))
      } else if (failure === 'touch') {
        fs.utimesSync(target, 1, 1)
      }
    }
    expect((await run()).warnings).toEqual([])
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({
      theme: edit ? 'custom' : 'dark',
      ...own
    })
    expect(readFileSync(record, 'utf8').trim()).toBe(syncDigests(next))
    await repeat()
  }
)

it('defers legacy retirement until oversized managed state is repaired', async () => {
  const { defaultHome, profileHome, run, repeat } = upgrade()
  const legacy = join(profileHome, '.config.json')
  const primary = join(profileHome, '.claude.json')
  const marker = join(profileHome, '..', '.claude.json.provider-cleanup-v1')
  for (const path of [legacy, join(defaultHome, '.config.json')]) {
    writeFileSync(path, '{}')
  }
  writeFileSync(primary, '{}'.padEnd(4 * 1024 * 1024 + 1))
  expect((await run()).surfaces['.claude.json']).toBe('failed')
  expect(fs.existsSync(marker)).toBe(false)
  expect(readFileSync(legacy, 'utf8')).toBe('{}')
  writeFileSync(primary, '{}')
  expect((await run()).warnings).toEqual([])
  expect(fs.existsSync(legacy)).toBe(false)
  expect(fs.existsSync(marker)).toBe(true)
  await repeat()
})

it('recovers an account hold left before active journals were introduced', async () => {
  const { profileHome, target, source, run, repeat } = upgrade()
  const marker = join(profileHome, '..', 'settings.json.provider-cleanup-v1')
  const held = `${target}.orca-publishing.0.stale`
  writeFileSync(marker, 'new')
  writeFileSync(held, '{"apiKeyHelper":"own"}')
  writeFileSync(source, '{"theme":"dark"}')
  expect((await run()).warnings).toEqual([])
  expect(fs.existsSync(held)).toBe(false)
  expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ apiKeyHelper: 'own', theme: 'dark' })
  expect(readFileSync(marker, 'utf8')).toBe('v2')
  await repeat()
})

it('restores an oversized concurrent save at the account path before retry', async () => {
  const { source, target, run } = upgrade()
  const edit = '{"theme":"custom"}'.padEnd(4 * 1024 * 1024 + 1)
  const copied = '{"apiKeyHelper":"old"}'
  writeFileSync(source, copied)
  writeFileSync(target, copied)
  await vi.mocked(rename).withImplementation(
    async (from, to) => {
      if (from === target) {
        writeFileSync(target, edit)
      }
      await fs.promises.rename(from, to)
    },
    async () => {
      expect((await run()).surfaces['settings.json']).toBe('failed')
    }
  )
  expect(readFileSync(target, 'utf8')).toBe(edit)
  expect((await run()).surfaces['settings.json']).toBe('failed')
  expect(readFileSync(target, 'utf8')).toBe(edit)
})
