import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAIN_BUILD_ENTRY_POINTS } from '../../../../config/build-plugins/main-build-entry-points'
import { WORKER_THREAD_ENTRY_NAMES } from '../../../../config/build-plugins/worker-thread-entry-names'
import {
  AGENT_HOOK_BIRTH_ADMISSION,
  AGENT_HOOK_CONSENT_ACTIVE,
  agentHookInstallPermission,
  isAgentHookInstallAllowed
} from '../../../shared/agent-hook-listener/configuration/agent-hook-consent'
import { getDefaultPersistedState } from '../../../shared/orca-profiles/constants'
import type { GlobalSettings } from '../../../shared/settings/global-settings-types'
import { ProfilePreferences } from '../../persistence/loading-store/profile-preferences/profile-preferences'
import { WriteSchedulingOperations } from '../../persistence/loading-store/profile-writing/write-scheduling'
import { runClaudeProfileSetup } from '../../claude-accounts/profiles/routing/claude-profile-launch-preparation'
import { createCodexRuntimeHomeLaunchPreparation } from '../../codex/configuration/homes/codex-runtime-home-launch-preparation'
import { prepareCodexPinnedLaunchHome } from '../../codex/history/resume/codex-pinned-launch-home-preparation'
import {
  _internals as codexHookReconcileInternals,
  reconcileCodexHooks,
  startCodexHooks
} from '../../codex/hooks/reconciliation/codex-hook-reconcile'
import {
  _resetAgentHookBirthProofForTests,
  startAgentHookBirthProof
} from './agent-hook-birth-proof'
import { runAgentHookConsentWorker } from './agent-hook-consent-worker'
import {
  _resetLocalAgentHookOwnerForTests,
  acquireLocalTreatmentAgentHookLock,
  bindLocalAgentHookOwner,
  getAgentHookOperationCoordinator,
  isInsideLocalAgentHookQueue,
  runLocalTreatmentAgentHookOperation,
  stopAndDrainLocalAgentHookOwner
} from './agent-hook-operation-coordinator'

function makeSettings(homeDir: string, overrides: Partial<GlobalSettings> = {}): GlobalSettings {
  return {
    ...getDefaultPersistedState(homeDir).settings,
    agentHookAdmission: AGENT_HOOK_BIRTH_ADMISSION,
    agentHookPrompt: 'all',
    ...overrides
  }
}

function makeFakeStore(initial: GlobalSettings) {
  let current = initial
  const listeners = new Set<(u: Partial<GlobalSettings>, s: GlobalSettings) => void>()
  return {
    getSettings: () => current,
    setSettings: (next: GlobalSettings, updates: Partial<GlobalSettings> = {}) => {
      current = next
      for (const l of listeners) {
        l(updates, current)
      }
    },
    onSettingsChanged: (l: (u: Partial<GlobalSettings>, s: GlobalSettings) => void) => {
      listeners.add(l)
      return () => listeners.delete(l)
    }
  }
}

describe('AgentHookOperationCoordinator, live guard, rollback invalidation, and writer joins', () => {
  let tempRoot = ''

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'orca-hook-coord-test-'))
    _resetLocalAgentHookOwnerForTests()
    _resetAgentHookBirthProofForTests()
    codexHookReconcileInternals.resetForTesting()
  })

  afterEach(async () => {
    await stopAndDrainLocalAgentHookOwner()
    _resetLocalAgentHookOwnerForTests()
    _resetAgentHookBirthProofForTests()
    codexHookReconcileInternals.resetForTesting()
    vi.restoreAllMocks()
    rmSync(tempRoot, { recursive: true, force: true })
  })

  it('keeps switch-off build entry points unchanged when AGENT_HOOK_CONSENT_ACTIVE is false', () => {
    expect(AGENT_HOOK_CONSENT_ACTIVE).toBe(false)
    expect('agent-hook-consent-worker-entry' in MAIN_BUILD_ENTRY_POINTS).toBe(false)
    expect(WORKER_THREAD_ENTRY_NAMES).not.toContain('agent-hook-consent-worker-entry')
  })

  it('blocks live install checks during pending, uncertain, active file targets (with opencode pair), damaged fields, birth proof, and shutdown', async () => {
    const store = makeFakeStore(makeSettings(tempRoot))
    bindLocalAgentHookOwner(store, true)
    const coord = getAgentHookOperationCoordinator(store, true)
    const perm = agentHookInstallPermission(() => store.getSettings(), true)!

    expect(isAgentHookInstallAllowed(store.getSettings(), 'claude', true)).toBe(true)
    expect(perm('claude')).toBe(true)

    coord.pending = true
    expect(isAgentHookInstallAllowed(store.getSettings(), 'claude', true)).toBe(false)
    expect(perm('codex')).toBe(false)
    coord.pending = false

    coord.uncertain = true
    expect(isAgentHookInstallAllowed(store.getSettings(), 'claude', true)).toBe(false)
    coord.uncertain = false

    // Active file targets pair opencode and opencode2 because they share TUI config.
    coord.setActiveFileTargets(['opencode'])
    expect(isAgentHookInstallAllowed(store.getSettings(), 'opencode', true)).toBe(false)
    expect(isAgentHookInstallAllowed(store.getSettings(), 'opencode2', true)).toBe(false)
    expect(isAgentHookInstallAllowed(store.getSettings(), 'cursor', true)).toBe(true)
    coord.setActiveFileTargets(null)

    // Audit gate 11: corrupt admission or prompt fails closed on the live guard.
    store.setSettings({
      ...makeSettings(tempRoot),
      // @ts-expect-error intentional corrupt admission for gate 11 test
      agentHookAdmission: { version: 2, state: 'corrupt' }
    })
    expect(isAgentHookInstallAllowed(makeSettings(tempRoot), 'claude', true)).toBe(false)
    store.setSettings({
      ...makeSettings(tempRoot),
      // @ts-expect-error intentional corrupt prompt for gate 11 test
      agentHookPrompt: 'yes'
    })
    expect(isAgentHookInstallAllowed(makeSettings(tempRoot), 'claude', true)).toBe(false)
    store.setSettings(makeSettings(tempRoot))

    // Existing profiles (no v2 new admission) and switch-off stay completely unaffected.
    const existing = makeSettings(tempRoot, {
      agentHookAdmission: undefined
    })
    expect(isAgentHookInstallAllowed(existing, 'claude', true)).toBe(true)
    expect(isAgentHookInstallAllowed(makeSettings(tempRoot), 'claude', false)).toBe(true)

    // Pending birth proof shuts the live guard until settled.
    const proofGate = Promise.withResolvers<'absent' | 'present'>()
    const proof = startAgentHookBirthProof(
      {
        profileBornThisLoad: true,
        updateSettings: () => {}
      },
      {
        active: true,
        isServeMode: false,
        rootTrace: 'absent',
        readFootprint: () => proofGate.promise
      }
    )
    expect(proof).not.toBeNull()
    expect(isAgentHookInstallAllowed(store.getSettings(), 'claude', true)).toBe(false)
    proofGate.resolve('absent')
    await proof
    expect(isAgentHookInstallAllowed(store.getSettings(), 'claude', true)).toBe(true)

    // Teardown drains and unbinds the live guard.
    await stopAndDrainLocalAgentHookOwner()
    expect(coord.isStopping()).toBe(true)
    expect(await coord.acquire()).toBeNull()
  })

  it('serializes concurrent writers, supports AsyncLocalStorage re-entrancy, and drains on shutdown', async () => {
    const store = makeFakeStore(makeSettings(tempRoot))
    bindLocalAgentHookOwner(store, true)
    const coord = getAgentHookOperationCoordinator(store, true)
    const order: string[] = []
    const entered = Promise.withResolvers<void>()
    const hold = Promise.withResolvers<void>()

    const first = coord.run(async () => {
      order.push('first:start')
      expect(isInsideLocalAgentHookQueue()).toBe(true)
      // Re-entrant lock inside the queue resolves immediately without deadlocking.
      const nestedRelease = await acquireLocalTreatmentAgentHookLock(store)
      expect(nestedRelease).not.toBeNull()
      nestedRelease!()
      entered.resolve()
      await hold.promise
      order.push('first:end')
    })

    const second = runLocalTreatmentAgentHookOperation(
      async () => {
        order.push('second')
      },
      { store }
    )

    try {
      await entered.promise
      expect(order).toEqual(['first:start'])
      const drain = stopAndDrainLocalAgentHookOwner(async () => {
        order.push('drain:custom')
      })
      // New work arriving during shutdown is skipped cleanly.
      const skipped = await runLocalTreatmentAgentHookOperation(
        async () => {
          order.push('should-not-run')
          return 'ran'
        },
        { store, onSkipped: () => 'skipped' }
      )
      expect(skipped).toBe('skipped')

      hold.resolve()
      await Promise.all([first, second, drain])
      expect(order).toEqual(['first:start', 'first:end', 'drain:custom'])
    } finally {
      hold.resolve()
    }
  })

  it('audit gate 11: ProfilePreferences rollback notifies listeners even when restored consent values compare equal and stays fenced while uncertain', async () => {
    const state = getDefaultPersistedState(tempRoot)
    state.settings = makeSettings(tempRoot, {
      agentHookPrompt: undefined,
      agentHookConsent: undefined
    })
    const runtime = {
      activeViewPreference: 'workspaces' as const,
      dataFile: join(tempRoot, 'orca.json'),
      githubCacheDirty: false,
      githubCachePersistedAt: null,
      githubCacheLegacyFileHash: null,
      githubCachePersistenceDisabled: false,
      githubCachePersistTimer: null,
      githubCacheRetryDelayMs: 0,
      githubCacheWriteListeners: new Set<() => void>(),
      profileMaintenancePending: false,
      quitFlushStarted: false,
      writesFrozen: true,
      dirtyProfileStateDomains: new Set<string>(),
      firstPendingSaveAt: null,
      pendingWrite: Promise.resolve(),
      writeGeneration: 0,
      lastNonLayoutSessionWriteGeneration: 0,
      writeTimer: null,
      writeTimerKind: null,
      protectedSecrets: { removeRetainedBlob: () => {} },
      stateWriteListeners: new Set(),
      settingsChangeListeners: new Set<
        (updates: Partial<GlobalSettings>, settings: GlobalSettings) => void
      >(),
      uiChangeListeners: new Set(),
      state,
      runDurableMutation: async (
        fn: () => { value: undefined; persist?: boolean; rollback?: () => void }
      ) => {
        const res = fn()
        // Simulate a flush failure after the optimistic update: restore via rollback then reject.
        res.rollback?.()
        throw new Error('disk flush failed')
      }
    }
    const scheduling = new WriteSchedulingOperations(
      // @ts-expect-error minimal test runtime matching WriteSchedulingOperationsRuntime
      runtime,
      {}
    )
    const prefs = new ProfilePreferences(
      // @ts-expect-error minimal test runtime matching ProfilePreferencesRuntime
      runtime,
      scheduling
    )
    const coord = getAgentHookOperationCoordinator(prefs, true)
    const seenSettings: Partial<GlobalSettings>[] = []
    let invalidations = 0
    prefs.onSettingsChanged((u) => seenSettings.push(u))
    coord.onInvalidated(() => {
      invalidations += 1
    })

    await expect(
      prefs.updateSettingsAndFlush({ agentHookPrompt: 'all' }, { notifyListeners: true })
    ).rejects.toThrow('disk flush failed')

    expect(prefs.getSettings().agentHookPrompt).toBeUndefined()
    expect(seenSettings).toEqual([{ agentHookPrompt: undefined }])
    expect(invalidations).toBe(1)

    // Uncertain saves stay fenced until cleared.
    coord.uncertain = true
    await expect(
      prefs.updateSettingsAndFlush({ agentHookPrompt: 'all' }, { notifyListeners: true })
    ).rejects.toThrow('disk flush failed')
    expect(invalidations).toBe(1)
  })

  it('races Claude profile setup and Codex writers against the shared hook queue with no late write or deadlock', async () => {
    const store = makeFakeStore(makeSettings(tempRoot))
    bindLocalAgentHookOwner(store, true)
    const coord = getAgentHookOperationCoordinator(store, true)
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const events: string[] = []

    // Start a real Codex reconciler and verify re-entrant reconcile inside the queue never deadlocks.
    startCodexHooks({
      pathReady: Promise.resolve(),
      isEnabled: () => false,
      resolveLaunchHome: () => null
    })

    const holdJob = coord.run(async () => {
      events.push('master-off:start')
      await reconcileCodexHooks({ realHomeLaunch: true })
      events.push('master-off:reentrant-codex-ok')
      entered.resolve()
      await gate.promise
      events.push('master-off:end')
    })

    await entered.promise

    // Race runClaudeProfileSetup while coordinator holds the lock and then retires.
    const profileHome = join(tempRoot, 'claude-profile')
    mkdirSync(profileHome, { recursive: true })
    const setupCalls: { hooks: boolean; excludeManagedHooks?: boolean }[] = []
    const claudeRace = runClaudeProfileSetup({
      profile: {
        version: 1,
        accountId: 'acc-1',
        target: { executionHostId: 'local', runtime: 'host' },
        home: profileHome
      },
      dataRoot: tempRoot,
      userHome: () => tempRoot,
      userConfigDir: () => join(tempRoot, '.claude'),
      envReady: Promise.resolve(),
      removalWait: () => undefined,
      getSettings: () => store.getSettings(),
      resolveCommand: () => join(tempRoot, 'no-claude'),
      runSetup: async (job) => {
        events.push('claude-setup:run')
        setupCalls.push({ hooks: job.hooks, excludeManagedHooks: job.excludeManagedHooks })
        return { outcome: 'prepared', surfaces: {}, warnings: [] }
      },
      invalidateAccountHomes: () => {}
    })

    // Race prepareCodexPinnedLaunchHome and createCodexRuntimeHomeLaunchPreparation.
    const pinnedHome = join(tempRoot, 'codex-pinned')
    mkdirSync(pinnedHome, { recursive: true })
    const systemCodexHome = join(tempRoot, 'codex-system')
    mkdirSync(systemCodexHome, { recursive: true })
    let pinnedHistoryPrepared = false
    const pinnedRace = prepareCodexPinnedLaunchHome(
      {
        getSettings: () => store.getSettings(),
        getRuntimeHome: () => ({
          prepareAccountHistoryForPinnedHome: async () => {
            pinnedHistoryPrepared = true
          }
        }),
        ensureSocketGuard: () => {}
      },
      pinnedHome,
      systemCodexHome
    )

    const runtimeHome = join(tempRoot, 'codex-runtime')
    mkdirSync(runtimeHome, { recursive: true })
    const prepareRuntimeLaunch = createCodexRuntimeHomeLaunchPreparation({
      getSettings: () => store.getSettings(),
      getRuntimeHome: () => ({
        prepareForCodexLaunchAsync: async () => runtimeHome
      })
    })
    const runtimeRace = prepareRuntimeLaunch(undefined, undefined, { launchesCodex: true })

    // Give all three racers a tick to queue behind holdJob, then retire while holdJob finishes.
    await new Promise((resolve) => setTimeout(resolve, 25))
    const drain = stopAndDrainLocalAgentHookOwner()
    gate.resolve()
    await Promise.all([holdJob, claudeRace, pinnedRace, runtimeRace, drain])

    expect(events.slice(0, 3)).toEqual([
      'master-off:start',
      'master-off:reentrant-codex-ok',
      'master-off:end'
    ])
    // Claude ran setup with hooks forced false & excludeManagedHooks true; Codex writers skipped hook writes.
    expect(setupCalls).toEqual([{ hooks: false, excludeManagedHooks: true }])
    expect(pinnedHistoryPrepared).toBe(true)
    expect(existsSync(join(pinnedHome, 'hooks.json'))).toBe(false)
    expect(existsSync(join(runtimeHome, 'hooks.json'))).toBe(false)
  })

  it('rejects missing, crashing, and timed-out consent worker threads without synchronous fallback', async () => {
    const baseJob = {
      kind: 'status' as const,
      userDataPath: tempRoot,
      isPackaged: false,
      managedAgents: ['cursor' as const]
    }
    await expect(
      runAgentHookConsentWorker(baseJob, join(tempRoot, 'does-not-exist.js'))
    ).rejects.toThrow()

    const crashFile = join(tempRoot, 'crash-worker.cjs')
    writeFileSync(crashFile, 'throw new Error("boom-from-worker");\n')
    await expect(runAgentHookConsentWorker(baseJob, crashFile)).rejects.toThrow('boom-from-worker')

    const hangFile = join(tempRoot, 'hang-worker.cjs')
    writeFileSync(hangFile, 'setTimeout(() => {}, 60000);\n')
    await expect(runAgentHookConsentWorker(baseJob, hangFile, 80)).rejects.toThrow('timed out')
  })
})
