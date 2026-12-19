import { createHash } from 'node:crypto'
import { basename, dirname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { lstatIfPresent as inspectFile } from '../../../filesystem/merged-directory-link'
import { CLAUDE_AUTH_ENV_VARS, isAuthLikeCustomHeaders } from '../../runtime-auth/environment'
import {
  type PendingCleanup,
  publishProfileFile,
  revision,
  unsafe
} from './claude-profile-publication'
import {
  parseProfileObject,
  readProfileObjectAsync,
  type ClaudeProfileRead
} from '../claude-profile-paths'
import { cleanCopiedSettings, digestValue } from './claude-profile-legacy-settings'
import { privateProfileFiles } from './claude-profile-sharing'
import {
  ClaudeProfileSurfaceError,
  type ClaudeProfileSurfaceOutcome
} from '../claude-profile-report'
import {
  isPrivateSetting,
  mergeSharedServers,
  privateClaudeEnv,
  selectSharedSettings
} from './claude-profile-private-settings'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Digests, not values, so proxy keys in settings are not stored a second time.
function digestSettings(value: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, digestValue(entry)]))
}

// Earlier records hashed either the entire environment or only removed sign-in values.
function legacyEnvDigests(env: unknown): string[] {
  if (!isPlainRecord(env)) {
    return []
  }
  const authKeys: readonly string[] = CLAUDE_AUTH_ENV_VARS
  const filtered = Object.entries(env).filter(([name, value]) => {
    const key = name.toUpperCase()
    return (
      !authKeys.includes(key) &&
      !(
        key === 'ANTHROPIC_CUSTOM_HEADERS' &&
        typeof value === 'string' &&
        isAuthLikeCustomHeaders(value)
      )
    )
  })
  const raw = digestValue(env)
  return filtered.length ? [raw, digestValue(Object.fromEntries(filtered))] : [raw]
}

function mergeSettings(
  defaults: Record<string, unknown>,
  digests: Record<string, string>,
  current: ClaudeProfileRead<Record<string, unknown>>,
  lastSync: ClaudeProfileRead<Record<string, unknown>>,
  legacy: { env: string[]; mcpServers?: string }
): Record<string, unknown> {
  if (current.kind !== 'present') {
    return { ...defaults }
  }
  const applySharedKey = (settings: Record<string, unknown>, key: string): void => {
    if (isPrivateSetting(key)) {
      return
    }
    if (key === 'env') {
      const privateEnv = privateClaudeEnv(current.value.env)
      if (isPlainRecord(defaults.env) || Object.keys(privateEnv).length > 0) {
        settings.env = { ...(isPlainRecord(defaults.env) ? defaults.env : {}), ...privateEnv }
      } else {
        delete settings.env
      }
      return
    }
    if (key === 'mcpServers') {
      const shared = isPlainRecord(defaults.mcpServers) ? defaults.mcpServers : undefined
      const servers = mergeSharedServers(current.value.mcpServers, shared ?? {})
      if (shared || Object.keys(servers).length > 0) {
        settings.mcpServers = servers
      } else {
        delete settings.mcpServers
      }
    } else if (Object.hasOwn(defaults, key)) {
      settings[key] = defaults[key]
    } else {
      delete settings[key]
    }
  }
  // Without a record the default home wins whole, except the account's own sign-in keys.
  if (lastSync.kind !== 'present') {
    const settings: Record<string, unknown> = { ...defaults }
    for (const key of Object.keys(current.value)) {
      if (isPrivateSetting(key)) {
        settings[key] = current.value[key]
      }
    }
    for (const key of ['env', 'mcpServers']) {
      if (Object.hasOwn(current.value, key)) {
        applySharedKey(settings, key)
      }
    }
    return settings
  }
  const last = lastSync.value
  const settings = { ...current.value }
  for (const key of new Set([...Object.keys(digests), ...Object.keys(last)])) {
    if (
      last[key] === digests[key] ||
      (key === 'env' && typeof last[key] === 'string' && legacy.env.includes(last[key])) ||
      (key === 'mcpServers' && legacy.mcpServers !== undefined && last[key] === legacy.mcpServers)
    ) {
      continue
    }
    applySharedKey(settings, key)
  }
  return settings
}

function targetHash(text: string | null): string | null {
  return text === null ? null : createHash('sha256').update(text).digest('hex')
}

function pendingBaseline(
  pending: PendingCleanup,
  current: ClaudeProfileRead<Record<string, unknown>>,
  hash: string | null
) {
  const applied = pending.applied
    ? parseProfileObject(pending.applied)
    : { kind: 'absent' as const }
  if (!pending.planned) {
    return applied
  }
  const plan = parseProfileObject(pending.planned)
  if (
    plan.kind !== 'present' ||
    !isPlainRecord(plan.value.digests) ||
    !(plan.value.preTargetHash === null || typeof plan.value.preTargetHash === 'string') ||
    !(plan.value.targetHash === null || typeof plan.value.targetHash === 'string')
  ) {
    throw new ClaudeProfileSurfaceError('unreadable', 'Pending settings plan is unreadable')
  }
  const value = plan.value.digests
  if (plan.value.targetHash !== hash) {
    if (plan.value.preTargetHash === hash || applied.kind === 'unavailable') {
      return applied
    }
    // An intervening save only proves a change for the keys it actually changed.
    const prior = applied.kind === 'present' ? applied.value : {}
    const actual: Record<string, string> =
      current.kind === 'present' ? digestSettings(current.value) : {}
    for (const key of new Set([...Object.keys(prior), ...Object.keys(value)])) {
      if (actual[key] === prior[key]) {
        if (Object.hasOwn(prior, key)) {
          value[key] = prior[key]
        } else {
          delete value[key]
        }
      }
    }
  }
  return { kind: 'present' as const, value, text: pending.planned }
}

/**
 * Apply each top-level key the default home changed since the last sync, and keep the rest of
 * the profile copy so settings Claude saves there itself, like `/model`, survive the next launch.
 */
export async function syncClaudeProfileSettings(
  source: string,
  target: string,
  record: string,
  isPrivateFile = privateProfileFiles(dirname(source)),
  eligible?: PendingCleanup
): Promise<ClaudeProfileSurfaceOutcome> {
  const original = await inspectFile(source)
  const previous = await inspectFile(record)
  if (
    unsafe(previous, original) ||
    (original?.isSymbolicLink() && (eligible || (!previous && (await inspectFile(target)))))
  ) {
    return 'user-owned'
  }
  if (await isPrivateFile(source, 'settings')) {
    return 'absent'
  }
  const input = await readProfileObjectAsync(source)
  if (input.kind === 'unavailable') {
    throw new ClaudeProfileSurfaceError('unreadable', 'Personal Claude settings are unreadable')
  }
  if (input.kind === 'absent' && basename(source) === 'settings.local.json') {
    return 'absent'
  }
  const snapshot = {
    path: source,
    original,
    text: input.kind === 'present' ? input.text : undefined
  }
  const personal = input.kind === 'present' ? input.value : {}
  const defaults = selectSharedSettings(personal)
  const legacy = {
    env: legacyEnvDigests(personal.env),
    mcpServers: isPlainRecord(personal.mcpServers) ? digestValue(personal.mcpServers) : undefined
  }
  const lastSync = await readProfileObjectAsync(record)
  const digests = digestSettings(defaults)
  const local = basename(source) === 'settings.local.json'
  if (lastSync.kind === 'unavailable') {
    throw new ClaudeProfileSurfaceError('unreadable', 'Profile settings record is unreadable')
  }
  let outcome: ClaudeProfileSurfaceOutcome | undefined
  for (let reads = 0; reads < 4 && !outcome; reads++) {
    const entry = await inspectFile(target)
    if (unsafe(entry, original)) {
      return 'user-owned'
    }
    const current = await readProfileObjectAsync(target)
    if (current.kind === 'unavailable' && (eligible || !(current.error instanceof SyntaxError))) {
      throw new ClaudeProfileSurfaceError('unreadable', 'Profile Claude settings are unreadable')
    }
    if (revision(await inspectFile(target)) !== revision(entry)) {
      continue
    }
    if (
      local &&
      current.kind === 'absent' &&
      lastSync.kind === 'present' &&
      !Object.keys(defaults).length
    ) {
      return 'unchanged'
    }
    const expected = current.kind === 'absent' ? null : (current.text ?? null)
    const hash = eligible ? targetHash(expected) : null
    const baseline =
      eligible && (eligible.planned || eligible.applied)
        ? pendingBaseline(eligible, current, hash)
        : lastSync
    if (baseline.kind === 'unavailable') {
      throw new ClaudeProfileSurfaceError('unreadable', 'Pending settings record is unreadable')
    }
    let settings: Record<string, unknown>
    let remove = false
    if (eligible && eligible.revisions[0] !== revision(entry)) {
      if (baseline.kind !== 'present') {
        outcome = 'unchanged'
        break
      }
      settings = mergeSettings(defaults, digests, current, baseline, legacy)
    } else if (eligible && current.kind === 'present') {
      const copied = local && input.kind === 'present' && current.text === input.text
      const value = local ? current.value : cleanCopiedSettings(current.value, personal, defaults)
      settings = copied
        ? defaults
        : baseline.kind === 'present'
          ? mergeSettings(defaults, digests, { ...current, value }, baseline, legacy)
          : value
      remove = copied && !Object.keys(defaults).length
    } else {
      settings = mergeSettings(defaults, digests, current, baseline, legacy)
    }
    if (
      !remove &&
      (current.kind === 'present'
        ? isDeepStrictEqual(settings, current.value)
        : current.kind === 'absent' && input.kind === 'absent')
    ) {
      await eligible?.saveDigests(digests)
      outcome = 'unchanged'
    } else {
      const contents = remove ? null : `${JSON.stringify(settings, null, 2)}\n`
      const applied = baseline.kind === 'present' ? baseline.value : null
      await eligible?.saveDigests(applied, {
        targetHash: targetHash(contents),
        preTargetHash: hash,
        digests
      })
      await publishProfileFile(
        target,
        entry,
        expected,
        contents,
        snapshot,
        eligible && (() => eligible.saveDigests(applied))
      )
      outcome = 'synced'
    }
  }
  if (!outcome) {
    throw new ClaudeProfileSurfaceError('locked', 'Profile Claude settings kept changing')
  }
  if (
    JSON.stringify(digests) !== JSON.stringify(lastSync.kind === 'present' ? lastSync.value : null)
  ) {
    await publishProfileFile(
      record,
      previous,
      lastSync.kind === 'present' ? lastSync.text : null,
      `${JSON.stringify(digests)}\n`,
      snapshot
    )
  }
  return outcome
}
