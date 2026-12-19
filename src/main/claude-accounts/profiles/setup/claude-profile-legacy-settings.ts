import { createHash } from 'node:crypto'
import { readFile, unlink, rename } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { parseJsonWithoutByteOrderMark } from '../../../../shared/text/byte-order-mark'
import {
  newHeldPathOf,
  recoverStaleHeldConfigs,
  restoreHeldAgentConfigAt
} from '../../../mcp-servers/agent-configs/agent-config-held-recovery'
import { lstatIfPresent } from '../../../filesystem/merged-directory-link'
import {
  isPrivateSetting,
  privateClaudeEnv,
  selectSharedSettings
} from './claude-profile-private-settings'

type Settings = Record<string, unknown>

function record(value: unknown): value is Settings {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function digestValue(entry: unknown): string {
  return createHash('sha256').update(JSON.stringify(entry)).digest('hex')
}

// Match entire server definitions: even one changed argument can redirect credentials.
function cleanServers(current: Settings, personal: Settings, shared: Settings): void {
  if (!record(current.mcpServers) || !record(personal.mcpServers) || !record(shared.mcpServers)) {
    return
  }
  const servers = { ...current.mcpServers }
  for (const [name, server] of Object.entries(personal.mcpServers)) {
    if (Object.hasOwn(servers, name) && isDeepStrictEqual(servers[name], server)) {
      servers[name] = shared.mcpServers[name]
    }
  }
  current.mcpServers = servers
}

export function cleanCopiedSettings(
  current: Settings,
  personal: Settings,
  shared: Settings,
  last: Settings = {}
): Settings {
  const result = { ...current }
  for (const [key, value] of Object.entries(current)) {
    const copied =
      (Object.hasOwn(personal, key) && isDeepStrictEqual(value, personal[key])) ||
      (typeof last[key] === 'string' && last[key] === digestValue(value))
    if (isPrivateSetting(key) && copied) {
      delete result[key]
    } else if (key.toLowerCase() === 'env' && record(value)) {
      const source = personal[key]
      const env = { ...value }
      for (const [name, entry] of Object.entries(privateClaudeEnv(value))) {
        if (copied || (record(source) && Object.hasOwn(source, name) && entry === source[name])) {
          delete env[name]
        }
      }
      if (Object.keys(env).length || !Object.keys(value).length) {
        result[key] = env
      } else {
        delete result[key]
      }
    } else if (key === 'mcpServers' && copied && record(value)) {
      result[key] = selectSharedSettings({ mcpServers: value }).mcpServers
    }
  }
  cleanServers(result, personal, shared)
  return result
}

export function cleanCopiedState(
  current: Settings,
  personal: Settings,
  shared: Settings
): Settings {
  const result = cleanCopiedSettings(current, personal, shared)
  if (record(current.projects) && record(personal.projects) && record(shared.projects)) {
    const projects = { ...current.projects }
    for (const [path, source] of Object.entries(personal.projects)) {
      const own = projects[path]
      const defaults = shared.projects[path]
      if (record(own) && record(source) && record(defaults)) {
        const project = { ...own }
        cleanServers(project, source, defaults)
        projects[path] = project
      }
    }
    result.projects = projects
  }
  return result
}

export async function removeExactCopy(source: string, target: string): Promise<boolean> {
  const { liveForeignHold } = await recoverStaleHeldConfigs(target)
  if (liveForeignHold) {
    throw new Error('Claude profile file is being updated')
  }
  const entry = await lstatIfPresent(target)
  if (!entry?.isFile() || entry.nlink !== 1n || !(await lstatIfPresent(source))?.isFile()) {
    return false
  }
  const bytes = await readFile(source)
  if (!bytes.length || !bytes.equals(await readFile(target))) {
    return false
  }
  if (!record(parseJsonWithoutByteOrderMark(bytes.toString('utf8')))) {
    return false
  }
  // Hold the directory entry before comparing again so a concurrent save survives.
  const held = newHeldPathOf(target)
  await rename(target, held)
  let matched = false
  try {
    const latest = await lstatIfPresent(held)
    matched =
      !!latest?.isFile() &&
      latest.ino === entry.ino &&
      latest.dev === entry.dev &&
      bytes.equals(await readFile(held))
  } finally {
    await (matched ? unlink(held) : restoreHeldAgentConfigAt(held, target))
  }
  return matched
}
