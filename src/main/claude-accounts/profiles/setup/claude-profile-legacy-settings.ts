import { createHash } from 'node:crypto'
import { readdir, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { errnoCodeOrUnknown } from '../../../../shared/errors/errno-code'
import { lstatIfPresent } from '../../../filesystem/merged-directory-link'
import { isPrivateSetting, privateClaudeEnv } from './claude-profile-private-settings'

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
  shared: Settings
): Settings {
  const result = { ...current }
  for (const [key, value] of Object.entries(current)) {
    if (
      isPrivateSetting(key) &&
      Object.hasOwn(personal, key) &&
      isDeepStrictEqual(value, personal[key])
    ) {
      delete result[key]
    } else if (key.toLowerCase() === 'env' && record(value)) {
      const source = personal[key]
      const env = { ...value }
      for (const [name, entry] of Object.entries(privateClaudeEnv(value))) {
        if (record(source) && Object.hasOwn(source, name) && entry === source[name]) {
          delete env[name]
        }
      }
      if (Object.keys(env).length || !Object.keys(value).length) {
        result[key] = env
      } else {
        delete result[key]
      }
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

export async function exactLegacy(file: string): Promise<boolean> {
  try {
    await stat(file)
  } catch (error) {
    if (errnoCodeOrUnknown(error) === 'ENOENT' && !(await lstatIfPresent(file))) {
      return false
    }
    throw error
  }
  if (!(await readdir(dirname(file))).includes('.config.json')) {
    throw new Error('Ambiguous Claude state filename')
  }
  return true
}
