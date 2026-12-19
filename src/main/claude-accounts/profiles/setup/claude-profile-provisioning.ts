import { readdirSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { isDefinitiveAbsence } from '../../../../shared/errors/definitive-filesystem-absence'
import { withClaudeGlobalConfigLock } from '../../../claude/configuration/claude-global-config-lock'
import { claudeGlobalConfigCandidates } from '../../../claude/configuration/claude-folder-trust-file-async'
import {
  publishProfileFile,
  revision,
  unsafe,
  syncProfileSurface
} from './claude-profile-publication'
import { CLAUDE_PROFILE_HISTORY_DIRS, mergeClaudeProfileDirectory } from './claude-profile-history'
import { readClaudeProfileObject, resolveClaudeDefaultHome } from '../claude-profile-paths'
import { lstatIfPresent } from './claude-profile-prompt-history'
import {
  ClaudeProfileSurfaceError,
  createClaudeProfileReport,
  runClaudeProfileSurface,
  warnClaudeProfile,
  type ClaudeProfileReport,
  type ClaudeProfileSurfaceOutcome
} from '../claude-profile-report'
import { lstatIfPresent as inspectFile } from '../../../filesystem/merged-directory-link'
import { cleanCopiedState, exactLegacy } from './claude-profile-legacy-settings'
import { syncClaudeProfileSettings } from './claude-profile-settings'
import { mergeClaudeProfileState, selectSharedClaudeProfileState } from './claude-profile-state'
import {
  copyClaudeProfileFile,
  linkClaudeProfileDirectory,
  privateProfileFiles,
  PRIVATE_FILES,
  SETTINGS_FILES
} from './claude-profile-sharing'

const CLAUDE_PROFILE_MEMORY_IMPORT = '@~/.claude/CLAUDE.md\n'

// Match runtime exclusions in Claude's self-hosted host-config snapshot.
const CLAUDE_RUNTIME_STATE_ENTRIES = [
  ...PRIVATE_FILES,
  'active-time.json',
  'antproto.json',
  'api-dumps',
  'backups',
  'bridge-spawn',
  'cache',
  'ccr',
  'ccr-home-seed.json',
  'chrome',
  'computer-use.lock',
  'daemon',
  'debug',
  'downloads',
  'dump-prompts',
  'feedback',
  'feedback-bundles',
  'file-history',
  'file-transfers',
  'gh-pr-status-cache.json',
  'history.jsonl',
  'ide',
  'image-cache',
  'jobs',
  'local',
  'local-settings',
  'logs',
  'loop.md',
  'mcp-discovery-cache',
  'mcp-needs-auth-cache.json',
  'mcp-skill-archives',
  'paste-cache',
  'plans',
  'policy-limits.json',
  'project-settings',
  'projects',
  'remote',
  'remote-control',
  'remote-settings.json',
  'scratch',
  'seed-admin',
  'server-sessions.json',
  'server.lock',
  'session-env',
  'sessions',
  'shares',
  'shell-snapshots',
  'startup-perf',
  'state',
  'stats-cache.json',
  'statsig',
  'storage-v2',
  'systemd',
  'tasks',
  'teams',
  'telemetry',
  'todos',
  'traces',
  'uploads',
  'usage-data'
] as const

// Settings and history have dedicated sharing paths; runtime state stays private.
const UNSHARED_ENTRIES: ReadonlySet<string> = new Set<string>([
  ...CLAUDE_RUNTIME_STATE_ENTRIES,
  ...SETTINGS_FILES,
  ...CLAUDE_PROFILE_HISTORY_DIRS
])

// Saved copies (`settings.json.bak.1`, `x.old`, `x.tmp`, `x~`, `settings copy.json`) can hold old
// keys. Only unambiguous backup forms: settings may read any other file from the account folder.
const DATA_EXT = '(json[5cl]?|ya?ml|toml|txt|ini|env|conf|cfg|xml|plist|db|sqlite3?)'
const SAVED_COPY_SUFFIX = /\.(bak|backup|orig|old)\d*([-_ ~][^.]*)?(\.[\d\-_:tz]+)*$|\.tmp$|~$/
// Claude's own interrupted atomic writes: `<file>.tmp.<8hex>` or `<file>.tmp.<pid>.<12hex>`.
const CLAUDE_WRITE_TEMP = /\.tmp\.(?:[0-9a-f]{8}|\d+\.[0-9a-f]{12})$/
const JSON_BACKUP = /\.json\.(bak|backup|orig|old)\d*(\.[^.]+)*$/
const BACKUP_TAG_BEFORE_EXT = new RegExp(`\\.(bak|backup|orig|old)\\d*\\.${DATA_EXT}$`)
const DATA_COPY = new RegExp(` (- )?copy( \\d+| \\(\\d+\\))?\\.${DATA_EXT}$`)

/** Lowercase names: on a case-insensitive disk `Settings.JSON` is the account's settings.json. */
function isUnsharedFile(lower: string): boolean {
  return (
    UNSHARED_ENTRIES.has(lower) ||
    SAVED_COPY_SUFFIX.test(lower) ||
    JSON_BACKUP.test(lower) ||
    DATA_COPY.test(lower) ||
    CLAUDE_WRITE_TEMP.test(lower) ||
    BACKUP_TAG_BEFORE_EXT.test(lower)
  )
}

function isSharedEntry(name: string): boolean {
  // Match Claude seeding exclusions for hidden state, daemon files, and per-folder memory.
  return (
    !UNSHARED_ENTRIES.has(name) &&
    !SETTINGS_FILES.includes(name.toLowerCase()) &&
    !name.startsWith('.') &&
    !name.startsWith('daemon') &&
    !name.startsWith('agent-memory')
  )
}

async function copyState(
  paths: { legacyFile: string; primaryFile: string },
  home: string,
  eligible?: string[]
): Promise<ClaudeProfileSurfaceOutcome> {
  const { legacyFile, primaryFile } = paths
  const source = (await exactLegacy(legacyFile)) ? legacyFile : primaryFile
  const original = await inspectFile(source)
  if (original && !original.isFile()) {
    return 'user-owned'
  }
  const input = readClaudeProfileObject(source)
  if (input.kind === 'absent' && !original && source === primaryFile) {
    return 'absent'
  }
  if (input.kind !== 'present') {
    throw new ClaudeProfileSurfaceError('unreadable', 'Personal Claude state is unreadable')
  }
  const personal = { path: source, original, text: input.text }
  const shared = selectSharedClaudeProfileState(input.value)
  const legacy = join(home, '.config.json')
  const old = (await exactLegacy(legacy)) ? await inspectFile(legacy) : undefined
  let bytes: string | null = null
  if (old) {
    if (source !== legacyFile || unsafe(old, original) || eligible?.[1] !== revision(old)) {
      return 'user-owned'
    }
    bytes = await readFile(legacy, 'utf8')
    if (bytes !== input.text) {
      return 'user-owned'
    }
  }
  const target = join(home, '.claude.json')
  const entry = await inspectFile(target)
  if (unsafe(entry, original)) {
    return 'user-owned'
  }
  const current = readClaudeProfileObject(target)
  if (current.kind === 'unavailable') {
    throw new ClaudeProfileSurfaceError('unreadable', 'Profile Claude state is unreadable')
  }
  const value = current.kind === 'present' ? current.value : {}
  const config = mergeClaudeProfileState(
    eligible?.[0] === revision(entry) ? cleanCopiedState(value, input.value, shared) : value,
    shared
  )
  if (old) {
    selectSharedClaudeProfileState(config)
  }
  const changed = !entry || JSON.stringify(config) !== JSON.stringify(value)
  if (!changed && !old) {
    return 'unchanged'
  }
  const result = await withClaudeGlobalConfigLock(target, async () => {
    const before = current.kind === 'present' ? current.text : null
    const replacement = changed ? `${JSON.stringify(config, null, 2)}\n` : before
    if (changed) {
      await publishProfileFile(target, entry, before, replacement, personal)
    }
    if (old) {
      const primary = await inspectFile(target)
      if (
        !primary ||
        unsafe(primary, original) ||
        (await readFile(target, 'utf8')) !== replacement
      ) {
        throw new ClaudeProfileSurfaceError('locked', 'Profile Claude state changed during sync')
      }
      await publishProfileFile(legacy, old, bytes, null, personal)
    }
    return entry ? ('merged' as const) : ('synced' as const)
  })
  if (result === 'locked') {
    throw new ClaudeProfileSurfaceError('locked', 'Profile Claude state is locked')
  }
  return result
}

/** Call after ownership checks on the execution host; preserve account-bound state and credentials. */
export async function provisionClaudeProfile(args: {
  profileHome: string
  userHome: string
  /** The user's own CLAUDE_CONFIG_DIR; `~/.claude` when unset. */
  userConfigDir?: string
  platform?: NodeJS.Platform
  /** Before the setup marker, a folder in the profile is one Claude made, not one the user owns. */
  firstSetup?: boolean
}): Promise<ClaudeProfileReport> {
  const platform = args.platform ?? process.platform
  const defaultHome = resolveClaudeDefaultHome(args.userHome, args.userConfigDir)
  const report = createClaudeProfileReport()
  // Import ~/.claude memory to avoid duplicate parent-memory loading; copy custom homes.
  const imported = resolve(defaultHome) === resolve(args.userHome, '.claude')
  let names: string[] = []
  try {
    names = readdirSync(defaultHome)
  } catch (error) {
    if (!isDefinitiveAbsence(error)) {
      warnClaudeProfile(report, 'profile', error)
    }
  }
  const privatePaths = [join(args.userHome, '.claude.json')]
  const settingsPaths: string[] = []
  for (const name of names) {
    const lower = name.toLowerCase()
    if (SETTINGS_FILES.includes(lower)) {
      settingsPaths.push(join(defaultHome, name))
    } else if (isUnsharedFile(lower)) {
      privatePaths.push(join(defaultHome, name))
    }
  }
  const isPrivateFile = privateProfileFiles(defaultHome, privatePaths, settingsPaths)
  for (const name of names.filter(isSharedEntry)) {
    const source = join(defaultHome, name)
    const target = join(args.profileHome, name)
    await runClaudeProfileSurface(report, name, async () => {
      // Share linked entries according to their target type.
      const entry = statSync(source, { throwIfNoEntry: false })
      if (entry?.isDirectory()) {
        const outcome = linkClaudeProfileDirectory(source, target, platform)
        // Why: a pane's `claude` can run before setup and create e.g. plugins/installed_plugins.json.
        return outcome === 'user-owned' && args.firstSetup && lstatIfPresent(target)?.isDirectory()
          ? mergeClaudeProfileDirectory(args.profileHome, defaultHome, name, platform, report)
          : outcome
      }
      // Directories, even linked ones, stay shared whatever their name.
      if (
        !entry?.isFile() ||
        isUnsharedFile(name.toLowerCase()) ||
        (await isPrivateFile(source, 'shared'))
      ) {
        return 'absent'
      }
      return name === 'CLAUDE.md' && imported
        ? copyClaudeProfileFile(source, target, () => Buffer.from(CLAUDE_PROFILE_MEMORY_IMPORT))
        : copyClaudeProfileFile(source, target)
    })
  }
  // A failed read must not re-enable cleanup of account edits on other surfaces.
  const cleanDirectories = new Map<string, string>()
  const syncSurface = (
    name: string,
    sync: (eligible?: string[]) => Promise<ClaudeProfileSurfaceOutcome>
  ) =>
    runClaudeProfileSurface(report, name, () =>
      syncProfileSurface(args.profileHome, name, args.firstSetup === false, cleanDirectories, sync)
    )
  for (const name of SETTINGS_FILES) {
    await syncSurface(name, (eligible) => {
      const source = join(defaultHome, name)
      // Keep separate sync records beside the setup marker, outside the folder Claude reads.
      return syncClaudeProfileSettings(
        source,
        join(args.profileHome, name),
        join(dirname(args.profileHome), name.replace('.json', '-sync.json')),
        isPrivateFile,
        eligible
      )
    })
  }
  const paths = claudeGlobalConfigCandidates({
    env: { CLAUDE_CONFIG_DIR: args.userConfigDir },
    homeDir: args.userHome,
    style: platform === 'win32' ? 'win32' : 'posix'
  })
  await syncSurface('.claude.json', (eligible) => copyState(paths, args.profileHome, eligible))
  return report
}
