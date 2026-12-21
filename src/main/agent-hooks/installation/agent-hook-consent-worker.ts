import { access } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { AgentHookConsentTarget } from '../../../shared/agent-hook-listener/configuration/agent-hook-consent'
import type {
  AgentHookInstallStatus,
  AgentHookTarget
} from '../../../shared/agent-hook-listener/configuration/agent-hook-types'
import type { GlobalSettings } from '../../../shared/settings/global-settings-types'
import * as wp from '../../worker-threads/worker-thread-entry-path'
import { spawnWorkerThread } from '../../worker-threads/worker-thread-spawn'
import type { LocalCliPresenceByAgent } from './local-agent-cli-presence'

const WORKER_ENTRY = 'agent-hook-consent-worker-entry.js'

// Codex reconciliation/trust locks and Grok Windows peer ownership stay in the owning process.
export const OWNER_MANAGED_HOOK_AGENTS: ReadonlySet<AgentHookTarget> = new Set(['codex', 'grok'])

export type AgentHookConsentWorkerJob = {
  kind: 'install' | 'remove' | 'status'
  userDataPath: string
  isPackaged: boolean
  env?: Record<string, string | undefined>
  settings?: GlobalSettings
  managedAgents: AgentHookTarget[]
  presenceAgents?: AgentHookConsentTarget[]
  knownPresentAgents?: AgentHookTarget[]
  consentActive?: boolean
  keepSharedEntries?: boolean
}

export type AgentHookConsentWorkerResult =
  | {
      ok: true
      statuses: AgentHookInstallStatus[]
      presenceByAgent?: LocalCliPresenceByAgent<AgentHookConsentTarget>
      presenceErrorDetail?: string | null
      presentBefore?: AgentHookTarget[]
    }
  | { ok: false; error: string }

/** Run blocking registry/presence work on a job-scoped worker thread; never fall back synchronously. */
export async function runAgentHookConsentWorker(
  job: AgentHookConsentWorkerJob,
  entryFile?: string,
  timeoutMs = 60_000
): Promise<AgentHookConsentWorkerResult> {
  const entry =
    entryFile ??
    wp.resolveWorkerThreadEntryPath(wp.currentWorkerEntryLayout(__dirname), WORKER_ENTRY)
  const exists = entryFile
    ? true
    : await access(entry).then(
        () => true,
        () => false
      )
  const target = exists ? entry : join(dirname(entry), '..', WORKER_ENTRY)
  return new Promise((resolve, reject) => {
    let settled = false
    let reply: AgentHookConsentWorkerResult | null = null
    const finish = (cb: () => void) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      cb()
    }
    const worker = spawnWorkerThread(target, {
      name: 'orca-agent-hook-consent',
      workerData: job
    })
    const timer = setTimeout(() => {
      finish(() => reject(new Error('Agent hook consent worker timed out')))
      void worker.terminate()
    }, timeoutMs)
    worker.once('message', (msg: AgentHookConsentWorkerResult) => {
      reply = msg
    })
    worker.once('error', (error) => finish(() => reject(error)))
    worker.once('exit', (code) =>
      finish(() =>
        reply ? resolve(reply) : reject(new Error(`Agent hook consent worker exited (${code})`))
      )
    )
  })
}
