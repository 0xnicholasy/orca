import { haveSameDisabledTuiAgents } from '../../../../shared/agent-launch/catalog/tui-agent-selection'
import type { AgentLaunchProfileSettings } from '../../../../shared/agent-launch/choices/tui-agent-launch-defaults'
import type { AgentStatusHooksSettings } from '../../../../shared/agent-hook-listener/configuration/agent-status-hooks-setting'
import {
  isAgentHookConsentProfile,
  isAgentHookInstallEnabled,
  isLocalAgentStatusHooksEnabled
} from '../../../../shared/agent-hook-listener/configuration/agent-hook-consent'
import { getAppEnvironment } from '../../../../shared/app-lifecycle/app-environment'
import { pendingAgentHookBirthProof } from '../../../agent-hooks/installation/agent-hook-birth-proof'
import {
  runLocalTreatmentAgentHookOperation,
  type AgentHookCoordinatorStore
} from '../../../agent-hooks/installation/agent-hook-operation-coordinator'
import { recordManagedHookInstallFailure } from '../../../agent-hooks/installation/install-telemetry'
import { getClaudeAgentViewService } from '../../../claude/agent-view/agent-view-service'
import { hermesLaunchNeedsPlugin } from '../../../hermes/hermes-arguments-profile'
import { isWslHostOrcadProcess } from '../../../wsl/filesystem/wsl-guest-windows-drive-path'
import type { RuntimeClientSettingsUpdate } from './runtime-client-settings-shape'

type HookReconcileSettings = AgentLaunchProfileSettings & NonNullable<AgentStatusHooksSettings>
type AgentViewSettings = Parameters<ReturnType<typeof getClaudeAgentViewService>['reconcile']>[0]

/** Runs `run` directly when no birth proof is pending, or after the pending proof settles. */
export function afterBirthProof<T>(run: () => Promise<T>): () => Promise<T> {
  return () => {
    const birthProof = pendingAgentHookBirthProof()
    return birthProof ? birthProof.then(run) : run()
  }
}

/** Reconciles Agent View with `settings` when idle, or with fresh settings after a pending proof. */
export function reconcileAgentView(
  settings: AgentViewSettings,
  getLatestSettings: () => AgentViewSettings | undefined,
  store?: AgentHookCoordinatorStore | null
): Promise<void> {
  const run = () =>
    runLocalTreatmentAgentHookOperation(
      () => getClaudeAgentViewService().reconcile(getLatestSettings() ?? settings),
      { store }
    )
  const birthProof = pendingAgentHookBirthProof()
  return birthProof ? birthProof.then(run) : run()
}

/** Enqueues treatment managed hook reconciliation on the shared hook queue instead of a separate tail. */
export function enqueueManagedHookReconcile(
  store: AgentHookCoordinatorStore | null | undefined,
  run: () => Promise<void>,
  enqueueDefault: (task: () => Promise<void>) => Promise<void>
): Promise<void> {
  const task = afterBirthProof(run)
  if (store && isAgentHookConsentProfile(store.getSettings())) {
    return runLocalTreatmentAgentHookOperation(task, { store })
  }
  return enqueueDefault(task)
}

export async function applyManagedHookReconcile(
  getSettings: () => AgentViewSettings | undefined,
  hermesOnly: boolean
): Promise<void> {
  const settings = getSettings()
  if (!settings) {
    return
  }
  const enabled = isLocalAgentStatusHooksEnabled(settings)
  if (isAgentHookConsentProfile(settings) && !enabled) {
    return
  }
  const { applyAgentStatusHooksEnabled } =
    await import('../../../agent-hooks/installation/managed-agent-hook-controls')
  await applyAgentStatusHooksEnabled(enabled, settings, {
    agents: hermesOnly ? ['hermes'] : undefined,
    // R42, COMPAT(wsl-bridge): the bridge's panes in this distro share these entries; drop at D4.
    keepSharedEntries: isWslHostOrcadProcess(),
    shouldHydrateShellPath: getAppEnvironment().isPackaged(),
    onInstallError: recordManagedHookInstallFailure,
    shouldContinue: (agent) => {
      const current = getSettings()
      return current !== undefined && isAgentHookInstallEnabled(current, agent)
    }
  })
}

/** Which managed hooks a settings.update must reinstall: all of them, Hermes only, or none. */
export function settingsUpdateHookReconcile(
  before: HookReconcileSettings,
  after: HookReconcileSettings,
  updates: RuntimeClientSettingsUpdate
): 'all' | 'hermes' | null {
  if (
    // An explicit enable while already enabled is a repair request (`orca agent hooks on`), so a wiped hook config reinstalls.
    updates.agentStatusHooksEnabled === true ||
    (typeof updates.agentStatusHooksEnabled === 'boolean' &&
      (before.agentStatusHooksEnabled !== false) !== updates.agentStatusHooksEnabled) ||
    (updates.disabledTuiAgents !== undefined &&
      !haveSameDisabledTuiAgents(before.disabledTuiAgents, after.disabledTuiAgents))
  ) {
    return 'all'
  }
  // Older clients still save Arguments here.
  return hermesLaunchNeedsPlugin(before, after) ? 'hermes' : null
}
