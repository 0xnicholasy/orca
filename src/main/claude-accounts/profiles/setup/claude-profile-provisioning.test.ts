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
import { rename, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { provisionClaudeProfile } from './claude-profile-provisioning'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs.promises>()
  return { ...actual, stat: vi.fn(actual.stat), rename: vi.fn(actual.rename) }
})

let root: string | undefined

afterEach(() => {
  if (root) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('provisionClaudeProfile', () => {
  it('copies shared files but never saved copies or private state', async () => {
    root = mkdtempSync(join(tmpdir(), 'orca-claude-provision-'))
    const userHome = join(root, 'home')
    const defaultHome = join(userHome, '.claude')
    const profileHome = join(root, 'profile', 'config')
    mkdirSync(defaultHome, { recursive: true })
    mkdirSync(profileHome, { recursive: true })
    const shared = [
      'CLAUDE.md',
      'keybindings.json',
      'settings.local.json',
      'statusline.sh',
      'old-statusline.sh',
      'aws-credential-export.sh',
      'credential-helper.sh',
      'credential-helper',
      'credential-helper.ksh',
      'settings-helper.sh',
      'settings.json.sh',
      'credential-helper.conf.sh',
      'statusline.settings.json',
      'id_ed25519-helper.sh',
      'settings-statusline.json',
      'corp-ca.pem',
      'settings.conf',
      'DAEMON-helper.sh',
      'old-key.txt',
      'status.json.backup-helper.sh',
      'settings.work.json'
    ]
    const leaked = [
      'settings.json.bak',
      'settings.json.bak-2026-10-13',
      'settings.json.backup-before-upgrade',
      'settings.json.bak1',
      'settings.json.bak.550e8400-e29b-41d4-a716-446655440000',
      'credentials.json.bak.foo',
      'HFI-AUTH.JSON',
      'settings.json.bak.123.550e8400-e29b-41d4-a716-446655440000.tmp',
      'Settings.JSON',
      'settings copy.json',
      'keybindings.json.orig',
      'keybindings.json.old',
      'keybindings copy 2.json',
      'statusline.sh~',
      'credentials.json.backup',
      'credentials copy.json',
      'credentials copy.db',
      'credentials - Copy (2).json',
      'settings.json.tmp.15878.639ba455f44a',
      'settings.json.tmp.1a2b3c4d',
      'credentials.bak.json',
      'settings.old.json'
    ]
    for (const name of [...shared, ...leaked]) {
      writeFileSync(join(defaultHome, name), '{"env":{"ANTHROPIC_API_KEY":"sk-old"}}')
    }

    // Directories are linked whatever their name; scripts in them may be configured commands.
    mkdirSync(join(defaultHome, 'old'))
    mkdirSync(join(defaultHome, 'Local'))
    mkdirSync(join(root, 'scripts'))
    symlinkSync(join(root, 'scripts'), join(defaultHome, 'scripts.bak'), 'junction')

    await provisionClaudeProfile({ profileHome, userHome })

    const copied = readdirSync(profileHome)
    expect(copied.filter((name) => leaked.includes(name))).toEqual([])
    expect(copied).toEqual(expect.arrayContaining([...shared, 'old', 'Local', 'scripts.bak']))
  })

  it('shares state from a user .claude.json that starts with a UTF-8 BOM', async () => {
    root = mkdtempSync(join(tmpdir(), 'orca-claude-provision-'))
    const userHome = join(root, 'home')
    const profileHome = join(root, 'profile', 'config')
    mkdirSync(userHome, { recursive: true })
    mkdirSync(profileHome, { recursive: true })
    writeFileSync(join(userHome, '.claude.json'), '\uFEFF{"theme":"dark","numStartups":3}')

    const report = await provisionClaudeProfile({ profileHome, userHome })

    expect(report.warnings).toEqual([])
    expect(report.surfaces['.claude.json']).toBe('synced')
    expect(JSON.parse(readFileSync(join(profileHome, '.claude.json'), 'utf8'))).toEqual({
      theme: 'dark'
    })
  })
})

it('isolates provider routing across settings, local overrides and shared state on setup and sync', async () => {
  root = mkdtempSync(join(tmpdir(), 'orca-claude-isolation-'))
  const userHome = join(root, 'home')
  const defaultHome = join(userHome, '.claude')
  const profileHome = join(root, 'profile', 'config')
  mkdirSync(defaultHome, { recursive: true })
  mkdirSync(profileHome, { recursive: true })
  const files = ['settings.json', 'settings.local.json', '.claude.json']
  const env = {
    Anthropic_Base_Url: 'https://other.invalid',
    anthropic_custom_headers: 'X-Route: other',
    ANTHROPIC_API_KEY: 'other',
    ANTHROPIC_AUTH_TOKEN: 'other',
    Claude_Code_Use_Bedrock: '1',
    CLAUDE_CODE_USE_VERTEX: '1',
    CLAUDE_CODE_USE_FOUNDRY: '1',
    ANTHROPIC_BEDROCK_BASE_URL: 'other',
    anthropic_vertex_project_id: 'other',
    ANTHROPIC_FOUNDRY_RESOURCE: 'other',
    CLOUD_ML_REGION: 'other',
    AWS_REGION: 'other',
    Anthropic_Aws_Api_Key: 'other',
    ANTHROPIC_GOOGLE_CLOUD_BASE_URL: 'other',
    ANTHROPIC_PROFILE: 'other',
    ANTHROPIC_FEDERATION_RULE_ID: 'other',
    ANTHROPIC_WORKSPACE_ID: 'other',
    CLAUDE_CODE_USE_ANTHROPIC_AWS: '1',
    CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: '1',
    CLAUDE_CODE_USE_MANTLE: '1',
    ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION: 'other',
    AWS_CONTAINER_AUTHORIZATION_TOKEN: 'other',
    Aws_Security_Token: 'other',
    AZURE_CLIENT_CERTIFICATE_PASSWORD: 'other',
    GOOGLE_APPLICATION_CREDENTIALS: 'other',
    CLAUDE_CODE_CUSTOM_OAUTH_URL: 'other'
  }
  const prefs = { model: 'opus', permissions: { allow: ['Read'] }, hooks: { Stop: [] } }
  const server = { command: 'tool', env: { MODE: 'safe' } }
  for (const theme of ['dark', 'light']) {
    const source = JSON.stringify({
      ...prefs,
      theme,
      apiKeyHelper: 'other',
      awsAuthRefresh: 'other',
      awsCredentialExport: 'other',
      otelHeadersHelper: 'other',
      env: { ...env, COLOR: theme },
      mcpServers: { tool: { ...server, env: { ...server.env, ...env } } }
    })
    for (const file of files) {
      writeFileSync(join(file === '.claude.json' ? userHome : defaultHome, file), source)
    }
    const report = await provisionClaudeProfile({ userHome, profileHome })
    expect(report.warnings).toEqual([])
    for (const file of files) {
      expect(
        readFileSync(join(file === '.claude.json' ? userHome : defaultHome, file), 'utf8')
      ).toBe(source)
      const target = join(profileHome, file)
      const expected = {
        ...(file === '.claude.json' ? {} : prefs),
        theme,
        env: { COLOR: theme, ...(theme === 'light' ? { ANTHROPIC_API_KEY: 'own' } : {}) },
        mcpServers: { tool: server }
      }
      expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual(expected)
      writeFileSync(
        target,
        JSON.stringify({ ...expected, env: { COLOR: theme, ANTHROPIC_API_KEY: 'own' } })
      )
    }
  }
})

it('skips unreadable or ambiguous configuration without falling back to a raw copy', async () => {
  root = mkdtempSync(join(tmpdir(), 'orca-claude-invalid-'))
  const userHome = join(root, 'home')
  const defaultHome = join(userHome, '.claude')
  const profileHome = join(root, 'profile', 'config')
  mkdirSync(defaultHome, { recursive: true })
  mkdirSync(profileHome, { recursive: true })
  const files = ['settings.json', 'settings.local.json', '.claude.json']
  for (const source of [
    '{"env":',
    '[]',
    '{"env":["ANTHROPIC_API_KEY=other"]}',
    '{"env":{"X":{}}}',
    '{"mcpServers":[{"env":{"ANTHROPIC_API_KEY":"private"}}]}',
    '{"mcpServers":{"tool":[{"env":{"ANTHROPIC_API_KEY":"private"}}]}}'
  ]) {
    for (const file of files) {
      writeFileSync(join(file === '.claude.json' ? userHome : defaultHome, file), source)
    }
    const report = await provisionClaudeProfile({ userHome, profileHome })
    for (const file of files) {
      expect(report.surfaces[file]).toBe('failed')
      expect(
        readFileSync(join(file === '.claude.json' ? userHome : defaultHome, file), 'utf8')
      ).toBe(source)
    }
    expect(readdirSync(profileHome)).toEqual([])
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

it.skipIf(process.platform === 'win32')(
  'leaves local permissions and their sync record alone for a dangling link',
  async () => {
    const fixture = profileFixture()
    const name = 'settings.local.json'
    const local = join(fixture.profileHome, name)
    const prefs = JSON.stringify({ permissions: { allow: ['Read'] }, hooks: { Stop: [] } })
    writeFileSync(local, prefs)
    symlinkSync('missing', join(fixture.defaultHome, name))
    await provisionClaudeProfile(fixture)
    expect(readFileSync(local, 'utf8')).toBe(prefs)
    expect(readdirSync(join(fixture.profileHome, '..'))).not.toContain('settings.local-sync.json')
  }
)

it.skipIf(process.platform === 'win32')(
  'rejects private aliases while sharing linked preferences and respecting destination links',
  async () => {
    const fixture = profileFixture()
    const { defaultHome, profileHome, userHome } = fixture
    writeFileSync(
      join(defaultHome, '.credentials.json'),
      '{"claudeAiOauth":{"accessToken":"private"}}'
    )
    symlinkSync('.credentials.json', join(defaultHome, 'settings.local.json'))
    symlinkSync('settings.local.json', join(defaultHome, 'prefs.json'))
    writeFileSync(join(userHome, 'prefs'), '{"model":"opus","env":{"ANTHROPIC_API_KEY":"other"}}')
    symlinkSync(join(userHome, 'prefs'), join(defaultHome, 'settings.json'))
    linkSync(join(userHome, 'prefs'), join(defaultHome, 'alias.json'))
    writeFileSync(join(userHome, 'safe'), 'shared')
    symlinkSync(join(userHome, 'safe'), join(defaultHome, 'script'))
    symlinkSync('script', join(defaultHome, 'custom'))
    writeFileSync(join(userHome, 'own'), 'own')
    symlinkSync(join(userHome, 'own'), join(profileHome, 'custom'))
    await provisionClaudeProfile(fixture)
    expect(readdirSync(profileHome).sort()).toEqual(['custom', 'script', 'settings.json'])
    expect(JSON.parse(readFileSync(join(profileHome, 'settings.json'), 'utf8'))).toEqual({
      model: 'opus'
    })
    expect(readFileSync(join(profileHome, 'script'), 'utf8')).toBe('shared')
    expect(readFileSync(join(profileHome, 'custom'), 'utf8')).toBe('own')
  }
)

it('keeps credentialed MCP definitions intact across settings and global and project state', async () => {
  const fixture = profileFixture()
  const { defaultHome, profileHome, userHome } = fixture
  const url = 'https://tool.invalid'
  const own = {
    env: { ANTHROPIC_API_KEY: 'own' },
    headers: { Authorization: 'own', 'Ocp-Apim-Subscription-Key': 'own', 'X-Auth': 'own' }
  }
  const old = { type: 'http', url, ...own }
  const current = {
    stable: old,
    public: { command: 'old' },
    path: { command: 'tool', env: { ...own.env, PATH: '/trusted' } },
    endpoint: { command: 'tool', env: { ...own.env, SERVICE_URL: url } },
    cwd: { command: 'tool', cwd: '/trusted', ...own },
    moved: old,
    transport: old,
    command: { command: 'old', ...own },
    args: { command: 'tool', args: ['old'], ...own }
  }
  const clean = {
    type: 'http',
    url,
    env: { ANTHROPIC_MODEL: 'opus' },
    headers: { Accept: 'text/plain' }
  }
  const incoming = {
    public: { command: 'new' },
    path: { command: 'tool', env: { PATH: '/other' } },
    endpoint: { command: 'tool', env: { SERVICE_URL: `${url}/new` } },
    cwd: { command: 'tool', cwd: '/other' },
    moved: { ...clean, url: `${url}/new` },
    transport: { ...clean, type: 'sse' },
    command: { command: 'new' },
    args: { command: 'tool', args: ['new'] }
  }
  const wrap = (mcpServers: unknown, state: boolean) =>
    JSON.stringify({ mcpServers, ...(state ? { projects: { repo: { mcpServers } } } : {}) })
  for (const file of ['settings.json', 'settings.local.json', '.claude.json']) {
    const state = file === '.claude.json'
    const source = join(state ? userHome : defaultHome, file)
    const target = join(profileHome, file)
    writeFileSync(source, wrap(current, state))
    await provisionClaudeProfile(fixture)
    expect(JSON.parse(readFileSync(target, 'utf8')).mcpServers.stable).toEqual({
      type: 'http',
      url
    })
    writeFileSync(target, wrap(current, state))
    writeFileSync(
      source,
      wrap(
        {
          ...incoming,
          stable: {
            ...clean,
            env: { ...clean.env, ANTHROPIC_PROFILE: 'other' },
            headers: {
              ...clean.headers,
              authorization: 'other',
              'X-Api-Key': 'other',
              'Ocp-Apim-Subscription-Key': 'other',
              'X-Auth': 'other',
              Cookie: 'other'
            }
          }
        },
        state
      )
    )
    await provisionClaudeProfile(fixture)
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual(
      JSON.parse(wrap({ ...current, public: incoming.public }, state))
    )
  }
})

it.skipIf(process.platform === 'win32')(
  'syncs preferences and both settings files despite a looping backup link',
  async () => {
    const fixture = profileFixture()
    const { defaultHome, profileHome } = fixture
    symlinkSync('old.json.bak', join(defaultHome, 'old.json.bak'))
    const files = ['prefs.json', 'settings.json', 'settings.local.json']
    for (const file of files) {
      writeFileSync(join(defaultHome, file), '{"theme":"dark"}')
    }
    await provisionClaudeProfile(fixture)
    expect(readdirSync(profileHome).sort()).toEqual(files)
    for (const file of files) {
      expect(JSON.parse(readFileSync(join(profileHome, file), 'utf8'))).toEqual({ theme: 'dark' })
    }
  }
)

it.each(['Settings.JSON', 'Settings.Local.JSON'])('blocks raw hardlinks to %s', async (name) => {
  const fixture = profileFixture()
  const settings = join(fixture.defaultHome, name)
  writeFileSync(settings, '{"env":{"ANTHROPIC_API_KEY":"private"}}')
  linkSync(settings, join(fixture.defaultHome, 'alias.json'))

  await provisionClaudeProfile(fixture)
  expect(readdirSync(fixture.profileHome)).not.toContain('alias.json')
})

it('blocks a settings hardlink when the settings identity lookup fails with EIO', async () => {
  const fixture = profileFixture()
  const settings = join(fixture.defaultHome, 'settings.json')
  writeFileSync(settings, '{"env":{"ANTHROPIC_API_KEY":"private"}}')
  linkSync(settings, join(fixture.defaultHome, 'alias.json'))

  await vi.mocked(stat).withImplementation(
    (path, options) => {
      if (path === settings) {
        throw Object.assign(new Error('I/O error'), { code: 'EIO' })
      }
      return fs.promises.stat(path, options)
    },
    async () => {
      const report = await provisionClaudeProfile(fixture)
      expect(readdirSync(fixture.profileHome)).not.toContain('alias.json')
      expect(report.surfaces['alias.json']).toBe('failed')
    }
  )
})

it.skipIf(process.platform === 'win32')(
  'keeps legacy account state out of linked settings',
  async () => {
    const fixture = profileFixture()
    const legacy = join(fixture.defaultHome, '.config.json')
    writeFileSync(legacy, '{"primaryApiKey":"private"}')
    symlinkSync('.config.json', join(fixture.defaultHome, 'settings.json'))
    linkSync(legacy, join(fixture.defaultHome, 'settings.local.json'))

    const report = await provisionClaudeProfile(fixture)
    expect(report.surfaces['settings.json']).toBe('absent')
    expect(report.surfaces['settings.local.json']).toBe('absent')
    expect(readdirSync(fixture.profileHome)).toEqual(['.claude.json'])
    expect(readFileSync(join(fixture.profileHome, '.claude.json'), 'utf8')).not.toContain('private')
  }
)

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

function upgrade() {
  const fixture = { ...profileFixture(), firstSetup: false }
  const account = join(fixture.profileHome, '..')
  const target = join(fixture.profileHome, 'settings.json')
  const source = join(fixture.defaultHome, 'settings.json')
  const record = join(account, 'settings-sync.json')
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
