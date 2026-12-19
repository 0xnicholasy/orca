import { randomUUID } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { link, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { runSerializedForClaudeConfig } from '../../../claude/configuration/claude-global-config-lock'
import { lstatIfPresent } from '../../../filesystem/merged-directory-link'
import { linkWithoutReplacing } from '../../../filesystem/link-without-replacing'
import {
  newHeldPathOf,
  recoverStaleHeldConfigs,
  restoreHeldAgentConfigAt
} from '../../../mcp-servers/agent-configs/agent-config-held-recovery'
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
  return { home, parent }
}

export async function syncProfileSurface(
  home: string,
  name: string,
  existing: boolean,
  clean: Map<string, string>,
  sync: (eligible?: string[]) => Promise<ClaudeProfileSurfaceOutcome>
): Promise<ClaudeProfileSurfaceOutcome> {
  return runSerializedForClaudeConfig(home, async () => {
    const directories = await checkDirectory(home)
    const marker = join(dirname(home), `${name}.provider-cleanup-v1`)
    const pending = `${marker}.pending`
    const files = [join(home, name)]
    if (name === '.claude.json') {
      files.push(join(home, '.config.json'))
    } else {
      files.push(join(dirname(home), name.replace('.json', '-sync.json')))
    }
    for (const file of files) {
      const dir = dirname(file) === home ? directories.home : directories.parent
      if (
        (await recoverStaleHeldConfigs(file, { revision: revision(dir), clean })).liveForeignHold
      ) {
        conflict()
      }
    }
    const done = await lstatIfPresent(marker)
    if (unsafe(done)) {
      return 'user-owned'
    }
    if (done) {
      return sync()
    }
    // Bind retries to the account revisions seen before the first attempt, even on read failure.
    const entry = await lstatIfPresent(pending)
    if (unsafe(entry)) {
      conflict()
    }
    const initial = entry
      ? await readFile(pending, 'utf8')
      : existing
        ? (await Promise.all(files.map(async (file) => revision(await lstatIfPresent(file))))).join(
            '\n'
          )
        : 'new'
    if (!entry) {
      await writeFile(pending, initial, { flag: 'wx', mode: 0o600 })
    }
    const outcome = await sync(initial === 'new' ? undefined : initial.split('\n'))
    if (outcome !== 'user-owned') {
      await checkDirectory(home)
      await rename(pending, marker)
    }
    return outcome
  })
}

export async function publishProfileFile(
  target: string,
  entry: BigIntStats | undefined,
  expected: string | null,
  contents: string | null,
  source: { path: string; original: BigIntStats | undefined; text: string | undefined }
): Promise<void> {
  const { path, original, text } = source
  const temp = `${target}.${randomUUID()}.tmp`
  const held = newHeldPathOf(target)
  let moved = false
  let committed = false
  const check = async () => {
    await checkDirectory(dirname(target))
    if (revision(await lstatIfPresent(path)) !== revision(original)) {
      conflict()
    }
  }
  await check()
  try {
    if (contents !== null) {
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
      if (text !== undefined && !Buffer.from(text).equals(await readFile(path))) {
        conflict()
      }
      if (
        !Buffer.from(expected).equals(await readFile(held)) ||
        revision(await lstatIfPresent(held)) !== revision(latest)
      ) {
        conflict()
      }
    }
    if (contents !== null && !(await linkWithoutReplacing(temp, target))) {
      conflict()
    }
    if (latest && revision(await lstatIfPresent(held)) !== revision(latest)) {
      conflict()
    }
    committed = true
  } finally {
    try {
      if (moved) {
        await (committed ? rm(held) : restoreHeldAgentConfigAt(held, target))
      }
    } finally {
      if (contents !== null) {
        await rm(temp, { force: true })
      }
    }
  }
}
