import { AsyncLocalStorage } from 'node:async_hooks'
import * as c from '../../../shared/agent-hook-listener/configuration/agent-hook-consent'
import { isTuiAgentEnabled } from '../../../shared/agent-launch/catalog/tui-agent-selection'
import { hasAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import * as q from '../../../shared/concurrency/keyed-serialized-operations'
import type { GlobalSettings } from '../../../shared/settings/global-settings-types'
import { pendingAgentHookBirthProof } from './agent-hook-birth-proof'

const KEY = 'agent-hooks'
const WATCH = new Set([
  'agentHookAdmission',
  'agentHookPrompt',
  'agentHookConsent',
  'disabledTuiAgents',
  'agentCmdOverrides',
  'agentDefaultEnv',
  'agentDefaultArgs',
  'agentLaunchChoices',
  'claudeSubagentNavigationEnabled'
])

type Target = c.AgentHookConsentTarget
export type AgentHookCoordinatorStore = {
  getSettings: () => Partial<Pick<GlobalSettings, 'disabledTuiAgents'>> &
    c.AgentHookConsentGlobalSettings
  onSettingsChanged?: (listener: (updates: Partial<GlobalSettings>) => void) => () => void
}
const ctx = new AsyncLocalStorage<Set<AgentHookOperationCoordinator>>()

/** Store-owned serialization queue, live pending gate, and invalidation subscription. */
export class AgentHookOperationCoordinator {
  private readonly queue = new Map<string, Promise<void>>()
  private readonly listeners = new Set<() => void>()
  private detach: (() => void) | null = null
  private files: ReadonlySet<Target> | null = null
  pending = false
  uncertain = false
  private stopping = false
  private retired = false

  constructor(
    readonly store: AgentHookCoordinatorStore,
    readonly active = c.AGENT_HOOK_CONSENT_ACTIVE
  ) {}

  isStopping = (): boolean => this.stopping || this.retired

  setActiveFileTargets(targets: Iterable<Target> | null): void {
    const s = targets ? new Set(targets) : null
    if (s && (s.has('opencode') || s.has('opencode2'))) {
      s.add('opencode').add('opencode2')
    }
    this.files = s
  }

  evaluateLiveGuard(agent: Target, active: boolean): boolean {
    if (this.retired || this.stopping || this.pending || this.uncertain) {
      return false
    }
    if (pendingAgentHookBirthProof() !== null || this.files?.has(agent)) {
      return false
    }
    const live = this.store.getSettings()
    const adm: unknown = live.agentHookAdmission
    if (adm !== undefined && !c.isKnownAgentHookAdmission(adm)) {
      return false
    }
    return (
      c.isAgentHookInstallAllowedPure(live, agent, active) &&
      isTuiAgentEnabled(agent, live.disabledTuiAgents)
    )
  }

  onInvalidated(listener: () => void): () => void {
    if (!this.active || this.retired) {
      return () => {}
    }
    if (!this.listeners.size && this.store.onSettingsChanged) {
      this.detach = this.store.onSettingsChanged((u) => {
        if (!this.pending && !this.uncertain && Object.keys(u).some((k) => WATCH.has(k))) {
          this.notifyInvalidated()
        }
      })
    }
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
      if (!this.listeners.size) {
        this.detach?.()
        this.detach = null
      }
    }
  }

  notifyInvalidated(): void {
    if (!this.active || this.retired || this.uncertain) {
      return
    }
    for (const fn of Array.from(this.listeners)) {
      try {
        fn()
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  acquire(): Promise<(() => void) | null> {
    if (this.isStopping()) {
      return Promise.resolve(null)
    }
    if (ctx.getStore()?.has(this)) {
      return Promise.resolve(() => {})
    }
    const entered = Promise.withResolvers<(() => void) | null>()
    const done = Promise.withResolvers<void>()
    void q.runKeyedSerializedOperation(this.queue, KEY, () => {
      if (this.isStopping()) {
        return Promise.resolve(entered.resolve(null))
      }
      entered.resolve(() => done.resolve())
      return done.promise
    })
    return entered.promise
  }

  async run<T>(op: () => Promise<T>): Promise<T> {
    const release = await this.acquire()
    if (!release) {
      throw new Error('Agent hook coordinator stopping')
    }
    try {
      return await ctx.run(new Set([...(ctx.getStore() ?? []), this]), op)
    } finally {
      release()
    }
  }

  async stopAndDrain(drain?: () => Promise<void>): Promise<void> {
    this.stopping = true
    const idle = Promise.resolve()
    await q.drainSerializedPromiseQueue(() => this.queue.get(KEY) ?? idle)
    if (drain) {
      await drain().catch(() => undefined)
    } else if (hasAppEnvironment()) {
      const m = await import('../../claude/agent-view/agent-view-service')
      await m
        .getClaudeAgentViewService()
        .ready()
        .catch(() => undefined)
    }
    this.retired = true
    this.files = null
    this.detach?.()
    this.detach = null
    this.listeners.clear()
  }
}

const byStore = new WeakMap<AgentHookCoordinatorStore, AgentHookOperationCoordinator>()
let localOwner: AgentHookOperationCoordinator | null = null

export function getAgentHookOperationCoordinator(
  store: AgentHookCoordinatorStore,
  active = c.AGENT_HOOK_CONSENT_ACTIVE
) {
  let item = byStore.get(store)
  if (!item || item.active !== active) {
    byStore.set(store, (item = new AgentHookOperationCoordinator(store, active)))
  }
  return item
}

export function bindLocalAgentHookOwner(
  store: AgentHookCoordinatorStore,
  active = c.AGENT_HOOK_CONSENT_ACTIVE
) {
  if (!active) {
    return () => Promise.resolve()
  }
  const owner = (localOwner = getAgentHookOperationCoordinator(store, active))
  c.setAgentHookLiveInstallGuard((agent, check) => owner.evaluateLiveGuard(agent, check))
  return () => stopAndDrainLocalAgentHookOwner()
}

export const isInsideLocalAgentHookQueue = (): boolean => Boolean(ctx.getStore()?.size)

export function acquireLocalTreatmentAgentHookLock(store?: AgentHookCoordinatorStore | null) {
  const on = localOwner?.active || c.AGENT_HOOK_CONSENT_ACTIVE
  const owner = store
    ? (byStore.get(store) ?? (on ? getAgentHookOperationCoordinator(store, true) : null))
    : localOwner
  if (!owner) {
    return Promise.resolve(() => {})
  }
  if (
    !owner.pending &&
    !owner.uncertain &&
    !c.isAgentHookConsentProfile(owner.store.getSettings(), owner.active)
  ) {
    return Promise.resolve(() => {})
  }
  return owner.acquire()
}

export async function runLocalTreatmentAgentHookOperation<T>(
  op: () => Promise<T>,
  opts: { store?: AgentHookCoordinatorStore | null; onSkipped?: () => T } = {}
): Promise<T> {
  const release = await acquireLocalTreatmentAgentHookLock(opts.store)
  if (!release) {
    return opts.onSkipped ? opts.onSkipped() : (undefined as T)
  }
  try {
    return await op()
  } finally {
    release()
  }
}

export async function stopAndDrainLocalAgentHookOwner(drain?: () => Promise<void>): Promise<void> {
  const owner = localOwner
  if (!owner) {
    return
  }
  await owner.stopAndDrain(drain)
  if (localOwner === owner) {
    _resetLocalAgentHookOwnerForTests()
  }
}

export function _resetLocalAgentHookOwnerForTests(): void {
  localOwner = null
  c.setAgentHookLiveInstallGuard(null)
}
