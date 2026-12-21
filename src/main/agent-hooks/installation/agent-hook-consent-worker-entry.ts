import { homedir, tmpdir } from 'node:os'
import { parentPort, workerData } from 'node:worker_threads'
import { setAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import type { AgentHookConsentTarget as T } from '../../../shared/agent-hook-listener/configuration/agent-hook-consent'
import type { AgentHookTarget as M } from '../../../shared/agent-hook-listener/configuration/agent-hook-types'
import { installWorkerSendLedger } from '../../worker-threads/worker-send-ledger'
import * as cli from './local-agent-cli-presence'
import * as ctrl from './managed-agent-hook-controls'
import type {
  AgentHookConsentWorkerJob as Job,
  AgentHookConsentWorkerResult as Res
} from './agent-hook-consent-worker'

installWorkerSendLedger('orca-agent-hook-consent')
if (!parentPort) {
  throw new Error('Agent hook consent batch must run on a worker thread')
}
const port = parentPort
// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: runAgentHookConsentWorker is the only spawner.
const job = workerData as Job

async function runJob(j: Job): Promise<Res> {
  for (const [k, v] of Object.entries(j.env ?? {})) {
    if (v === undefined) {
      delete process.env[k]
    } else {
      process.env[k] = v
    }
  }
  const home = homedir()
  const getPath = (n: string) =>
    n === 'userData' ? j.userDataPath : n === 'temp' ? tmpdir() : home
  const app = { getPath, getAppPath: () => process.cwd(), getVersion: () => '0.0.0' }
  const ops = {
    isPackaged: () => j.isPackaged,
    onWillQuit: () => {},
    exit: (c = 0) => process.exit(c)
  }
  setAppEnvironment({ ...app, ...ops, getAppMetrics: () => [] })
  const agents = j.managedAgents
  if (j.kind === 'status') {
    return {
      ok: true,
      statuses: agents.length ? await ctrl.getManagedAgentHookStatuses({ agents }) : []
    }
  }
  if (j.kind === 'remove') {
    const before = agents.length ? await ctrl.getManagedAgentHookStatuses({ agents }) : []
    const had = (s: (typeof before)[number]) =>
      s.managedHooksPresent || s.state === 'error' || s.state === 'partial'
    const presentBefore = before.filter(had).map((s) => s.agent)
    const rm = !j.keepSharedEntries && agents.length > 0
    const statuses = rm
      ? await ctrl.removeManagedAgentHooks({ agents, launchSettings: j.settings })
      : before
    return { ok: true, statuses, presentBefore }
  }
  let presence: cli.LocalCliPresenceByAgent<T> = {}
  let err: string | null = null
  if (j.presenceAgents?.length) {
    try {
      const o = { shouldHydrateShellPath: j.isPackaged }
      presence = await cli.detectLocalTuiAgentCliPresence(j.presenceAgents, j.settings, o)
    } catch (e) {
      err = e instanceof Error ? e.message : String(e)
    }
  }
  const mp: cli.LocalCliPresenceByAgent<M> = Object.fromEntries(
    agents.flatMap((a) => (presence[a] ? [[a, presence[a]!]] : []))
  )
  const base = { agents, knownPresentAgents: j.knownPresentAgents, presenceByAgent: mp }
  const extra = { presenceErrorDetail: err, userInitiated: true, consentActive: j.consentActive }
  const statuses = agents.length
    ? await ctrl.installManagedAgentHooks(j.settings, { ...base, ...extra })
    : []
  return { ok: true, statuses, presenceByAgent: presence, presenceErrorDetail: err }
}

const onErr = (e: unknown) =>
  port.postMessage({ ok: false, error: e instanceof Error ? e.message : String(e) })
void runJob(job)
  .then((r) => port.postMessage(r), onErr)
  .finally(() => port.close())
