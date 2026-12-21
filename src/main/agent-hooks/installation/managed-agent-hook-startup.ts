import {
  isAgentHookInstallEnabled,
  isLocalAgentStatusHooksEnabled
} from '../../../shared/agent-hook-listener/configuration/agent-hook-consent'
import { startCodexHooks } from '../../codex/hooks/reconciliation/codex-hook-reconcile'
import {
  ensureAgentHookBirthProof,
  runAfterAgentHookBirthProof,
  type BirthProofStore
} from './agent-hook-birth-proof'
import {
  acquireLocalTreatmentAgentHookLock,
  type AgentHookCoordinatorStore
} from './agent-hook-operation-coordinator'
import { recordManagedHookInstallFailure } from './install-telemetry'
import { hydrateAgentCliShellPath } from './local-agent-cli-presence'
import type { installManagedAgentHooks } from './managed-agent-hook-controls'

type StartupHookSettings = NonNullable<Parameters<typeof installManagedAgentHooks>[0]>

export function reconcileStartupManagedAgentHooks(host: {
  store?: AgentHookCoordinatorStore
  getSettings: () => StartupHookSettings
  isQuitting: () => boolean
  shouldHydrateShellPath: boolean
}): void {
  if (!isLocalAgentStatusHooksEnabled(host.getSettings())) {
    return
  }
  void import('./managed-agent-hook-controls')
    .then(async ({ installManagedAgentHooks: installHooks }) => {
      const release = await acquireLocalTreatmentAgentHookLock(host.store)
      if (!release || host.isQuitting() || !isLocalAgentStatusHooksEnabled(host.getSettings())) {
        release?.()
        return
      }
      return installHooks(host.getSettings(), {
        shouldHydrateShellPath: host.shouldHydrateShellPath,
        onInstallError: recordManagedHookInstallFailure,
        shouldContinue: (agent) =>
          !host.isQuitting() && isAgentHookInstallEnabled(host.getSettings(), agent)
      }).finally(release)
    })
    .catch((error: unknown) =>
      console.warn('[agent-hooks] failed to reconcile managed hooks on startup:', error)
    )
}

/** Register desktop Codex and managed agent hook passes behind any pending new-profile check. */
export function startDesktopAgentHooks(host: {
  store: BirthProofStore & { getSettings: () => StartupHookSettings }
  providerMaintenanceReady: Promise<void>
  isPackaged: boolean
  installManagedHooks: boolean
  isQuitting: () => boolean
  resolveCodexLaunchHome: () => string | null
}): void {
  const birthProof = ensureAgentHookBirthProof(host.store)
  const pathReady = host.isPackaged ? hydrateAgentCliShellPath() : Promise.resolve()
  startCodexHooks({
    startAfter: host.providerMaintenanceReady,
    // pathReady is not releasable by early pane spawns, so Codex reconcile never outraces birthProof.
    pathReady: birthProof ? Promise.all([birthProof, pathReady]) : pathReady,
    isEnabled: () => isAgentHookInstallEnabled(host.store.getSettings(), 'codex'),
    resolveLaunchHome: host.resolveCodexLaunchHome
  })
  if (host.installManagedHooks) {
    runAfterAgentHookBirthProof(birthProof, () => {
      reconcileStartupManagedAgentHooks({
        store: host.store,
        getSettings: () => host.store.getSettings(),
        isQuitting: host.isQuitting,
        shouldHydrateShellPath: host.isPackaged
      })
    })
  }
}
