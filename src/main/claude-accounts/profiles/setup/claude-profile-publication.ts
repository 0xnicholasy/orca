import { randomUUID } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { link, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { runSerializedForClaudeConfig } from '../../../claude/configuration/claude-global-config-lock'
import { lstatIfPresent } from '../../../filesystem/merged-directory-link'
import { linkWithoutReplacing } from '../../../filesystem/link-without-replacing'
import {
  isLiveForeignPublisher,
  newHeldPathOf,
  recoverStaleHeldConfigs,
  restoreHeldAgentConfigAt
} from '../../../mcp-servers/agent-configs/agent-config-held-recovery'
import { readProfileBytes, PROFILE_FILE_LIMIT } from '../claude-profile-paths'
import {
  ClaudeProfileSurfaceError,
  type ClaudeProfileSurfaceOutcome
} from '../claude-profile-report'

export function revision(entry?: BigIntStats): string {
  return entry ? `${entry.dev}:${entry.ino}:${entry.ctimeNs}:${entry.mtimeNs}` : 'absent'
}

export function unsafe(entry?: BigIntStats, source?: BigIntStats): boolean {
  return (
    !!entry &&
    (!entry.isFile() ||
      entry.nlink !== 1n ||
      (entry.dev === source?.dev && entry.ino === source.ino))
  )
}

function conflict(): never {
  throw new ClaudeProfileSurfaceError('locked', 'Claude profile changed during sync')
}

async function checkDirectory(dir: string) {
  const [home, parent] = await Promise.all([lstatIfPresent(dir), lstatIfPresent(dirname(dir))])
  if (!home?.isDirectory() || !parent?.isDirectory()) {
    conflict()
  }
}

function activePath(target: string): string {
  return join(dirname(target), `.orca-${basename(target)}.active`)
}

function checkSize(text: string) {
  if (Buffer.byteLength(text) > PROFILE_FILE_LIMIT) {
    throw new ClaudeProfileSurfaceError('unreadable', 'Claude profile file too large')
  }
}

type SettingsPlan = {
  targetHash: string | null
  preTargetHash: string | null
  digests: Record<string, string>
}

export type PendingCleanup = {
  revisions: string[]
  applied?: string
  planned?: string
  saveDigests: (applied: Record<string, unknown> | null, planned?: SettingsPlan) => Promise<void>
}

export async function syncProfileSurface(
  home: string,
  name: string,
  existing: boolean,
  sync: (pending?: PendingCleanup) => Promise<ClaudeProfileSurfaceOutcome>
): Promise<ClaudeProfileSurfaceOutcome> {
  return runSerializedForClaudeConfig(home, async () => {
    await checkDirectory(home)
    const marker = join(dirname(home), `${name}.provider-cleanup-v1`)
    const pending = `${marker}.pending`
    const files = [join(home, name)]
    if (name === '.claude.json') {
      files.push(join(home, '.config.json'))
    } else {
      files.push(join(dirname(home), name.replace('.json', '-sync.json')))
    }
    const done = await lstatIfPresent(marker)
    if (unsafe(done)) {
      return 'user-owned'
    }
    const writeState = async (file: string, contents: string) => {
      const temp = `${file}.${randomUUID()}.tmp`
      await checkDirectory(home)
      try {
        await writeFile(temp, contents, { flag: 'wx', mode: 0o600 })
        await rename(temp, file)
      } finally {
        await rm(temp, { force: true })
      }
    }
    const completed = done?.size === 2n && (await readProfileBytes(marker)).toString() === 'v2'
    for (const file of files) {
      const active = activePath(file)
      const journal = await lstatIfPresent(active)
      if (!completed || journal) {
        if (
          unsafe(journal) ||
          (journal &&
            isLiveForeignPublisher(Number((await readProfileBytes(active)).toString()))) ||
          (await recoverStaleHeldConfigs(file, readProfileBytes)).liveForeignHold
        ) {
          conflict()
        }
        if (journal) {
          await rm(active)
        }
      }
    }
    if (done) {
      if (!completed) {
        await writeState(marker, 'v2')
      }
      return sync()
    }
    // Bind retries to the account revisions seen before the first attempt, even on read failure.
    const entry = await lstatIfPresent(pending)
    if (unsafe(entry)) {
      conflict()
    }
    const initial = entry
      ? (await readProfileBytes(pending)).toString()
      : existing
        ? (await Promise.all(files.map(async (file) => revision(await lstatIfPresent(file))))).join(
            '\n'
          )
        : 'new'
    if (!entry) {
      await writeFile(pending, initial, { flag: 'wx', mode: 0o600 })
    }
    const [target, record, applied, planned] = initial.split('\n', 4)
    const revisions = [target, record]
    const saveDigests: PendingCleanup['saveDigests'] = async (baseline, plan) => {
      const lines = [...revisions, baseline ? JSON.stringify(baseline) : '']
      if (plan) {
        lines.push(JSON.stringify(plan))
      }
      const updated = lines.join('\n')
      checkSize(updated)
      await writeState(pending, updated)
    }
    const outcome = await sync(
      initial === 'new' ? undefined : { revisions, applied, planned, saveDigests }
    )
    if (outcome !== 'user-owned') {
      await writeState(marker, 'v2')
      await rm(pending)
    }
    return outcome
  })
}

export async function publishProfileFile(
  target: string,
  entry: BigIntStats | undefined,
  expected: string | null,
  contents: string | null,
  source: { path: string; original: BigIntStats | undefined; text: string | undefined },
  onFailure?: () => Promise<void>
): Promise<void> {
  const { path, original, text } = source
  const temp = `${target}.${randomUUID()}.tmp`
  const held = newHeldPathOf(target)
  let active = false
  let moved = false
  let committed = false
  const check = async () => {
    await checkDirectory(dirname(target))
    if (revision(await lstatIfPresent(path)) !== revision(original)) {
      conflict()
    }
  }
  let installed = false
  try {
    await check()
    if (contents !== null) {
      checkSize(contents)
      await writeFile(temp, contents, {
        flag: 'wx',
        mode: entry ? Number(entry.mode) & 0o777 : 0o600
      })
      // Verify no-replace publication is supported before taking the account file aside.
      if (entry) {
        const probe = `${temp}.link-probe`
        await link(temp, probe)
        await rm(probe)
      }
    }
    await check()
    const current = await lstatIfPresent(target)
    if (unsafe(current, original) || revision(current) !== revision(entry)) {
      conflict()
    }
    let latest: BigIntStats | undefined
    if (entry) {
      await writeFile(activePath(target), String(process.pid), { flag: 'wx', mode: 0o600 })
      active = true
      await rename(target, held)
      moved = true
      latest = await lstatIfPresent(held)
      if (
        !latest ||
        unsafe(latest, original) ||
        latest.dev !== entry.dev ||
        latest.ino !== entry.ino ||
        expected === null
      ) {
        conflict()
      }
      await check()
      if (text !== undefined && !Buffer.from(text).equals(await readProfileBytes(path))) {
        conflict()
      }
      if (
        !Buffer.from(expected).equals(await readProfileBytes(held)) ||
        revision(await lstatIfPresent(held)) !== revision(latest)
      ) {
        conflict()
      }
    }
    if (contents !== null && !(await linkWithoutReplacing(temp, target))) {
      conflict()
    }
    installed = contents !== null
    if (latest && revision(await lstatIfPresent(held)) !== revision(latest)) {
      conflict()
    }
    committed = true
  } catch (error) {
    if (!installed) {
      await onFailure?.().catch(() => undefined)
    }
    throw error
  } finally {
    try {
      if (moved) {
        await (committed ? rm(held) : restoreHeldAgentConfigAt(held, target, readProfileBytes))
      }
      if (active) {
        await rm(activePath(target))
      }
    } finally {
      if (contents !== null) {
        await rm(temp, { force: true })
      }
    }
  }
}
