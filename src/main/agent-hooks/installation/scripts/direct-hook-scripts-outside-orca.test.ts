import { spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  getManagedScript as getAntigravityScript,
  getWindowsWrapperScript as getAntigravityWindowsWrapperScript
} from '../../../antigravity/hook-script'
import { getAntigravityTuiStateScript } from '../../../antigravity/tui-state-script'
import { getManagedScript as getClaudeScript } from '../../../claude/hooks/hook-script'
import { getManagedStatusLineScript } from '../../../claude/hooks/statusline-script'
import { getWindowsClaudeHookEntry } from '../../../claude/hooks/windows-hook-files'
import { getManagedScript as getCodexScript } from '../../../codex/hooks/definitions/codex-hook-script'
import { buildCommandCodeManagedScript } from '../../../command-code/command-code-managed-script'
import { getManagedScript as getCopilotScript } from '../../../copilot/copilot-managed-script'
import {
  getManagedScript as getCursorScript,
  getWindowsPromptWrapperScript as getCursorWindowsPromptWrapperScript
} from '../../../cursor/hook-script'
import { devinHookService, getManagedScript as getDevinScript } from '../../../devin/hook-service'
import { getDevinManagedScriptPath } from '../../../devin/hook-settings'
import { getManagedScript as getDroidScript } from '../../../droid/hook-service'
import { getManagedScript as getDshScript } from '../../../dsh/hook-service'
import { getManagedScript as getGeminiScript } from '../../../gemini/hook-service'
import { getGrokManagedScript } from '../../../grok/grok-hook-script'
import { buildWindowsGrokHookScript } from '../../../grok/windows-grok-hook-script'
import { getManagedScript as getJcodeScript, jcodeHookService } from '../../../jcode/hook-service'
import { getJcodeManagedScriptPath } from '../../../jcode/hook-settings'
import { getManagedScript as getKimiScript } from '../../../kimi/hook-service'
import { getManagedScript as getKiroScript } from '../../../kiro/hook-service'
import { getManagedScript as getMuseScript } from '../../../muse/hook-service'
import { getManagedScript as getZcodeScript } from '../../../zcode/hook-service'
import {
  WINDOWS_HOOK_ENDPOINT_LOAD_COMMAND,
  WINDOWS_HOOK_STDIN_DRAIN_COMMAND
} from './hook-stdin-contract'

const REAL_HOME = realpathSync(homedir())
const BASE_TMPDIR = tmpdir()

const ISOLATED_ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'DSH_HOME',
  'ZCODE_CLI_SETTINGS_FILE',
  'JCODE_HOME',
  'KIMI_CODE_HOME',
  'KIRO_HOME',
  'FACTORY_HOME_OVERRIDE',
  'TMPDIR',
  'TEMP'
] as const

function assertPathInsideSandbox(targetPath: string, sandboxRoot: string, label: string): void {
  const canonicalSandbox = realpathSync(sandboxRoot)
  const resolved = existsSync(targetPath) ? realpathSync(targetPath) : resolve(targetPath)
  if (resolved === REAL_HOME) {
    throw new Error(`Refusing to run hook script test with ${label} resolving to real home`)
  }
  if (resolved !== canonicalSandbox && !resolved.startsWith(`${canonicalSandbox}/`)) {
    throw new Error(`Refusing to run hook script test with ${label} outside sandbox: ${resolved}`)
  }
}

function assertIsolatedHomeEnv(env: NodeJS.ProcessEnv, sandboxRoot: string): void {
  for (const key of ISOLATED_ENV_KEYS) {
    const value = env[key]
    if (!value) {
      continue
    }
    assertPathInsideSandbox(value, sandboxRoot, key)
  }
}

function buildIsolatedEnv(
  sandboxRoot: string,
  overrides: NodeJS.ProcessEnv = {}
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: sandboxRoot,
    USERPROFILE: sandboxRoot,
    CODEX_HOME: sandboxRoot,
    CLAUDE_CONFIG_DIR: sandboxRoot,
    APPDATA: join(sandboxRoot, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(sandboxRoot, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(sandboxRoot, '.config'),
    XDG_DATA_HOME: join(sandboxRoot, '.local', 'share'),
    XDG_STATE_HOME: join(sandboxRoot, '.local', 'state'),
    XDG_CACHE_HOME: join(sandboxRoot, '.cache'),
    DSH_HOME: join(sandboxRoot, '.dsh'),
    ZCODE_CLI_SETTINGS_FILE: join(sandboxRoot, '.zcode', 'cli', 'setting.json'),
    JCODE_HOME: join(sandboxRoot, '.jcode'),
    KIMI_CODE_HOME: join(sandboxRoot, '.kimi-code'),
    KIRO_HOME: join(sandboxRoot, '.kiro'),
    FACTORY_HOME_OVERRIDE: sandboxRoot,
    TMPDIR: sandboxRoot,
    TEMP: sandboxRoot,
    ...overrides
  }
  assertIsolatedHomeEnv(env, sandboxRoot)
  return env
}

function expectOrderedSubstrings(
  content: string,
  first: string,
  second: string,
  label: string
): void {
  const firstIdx = content.indexOf(first)
  const secondIdx = content.indexOf(second)
  expect(firstIdx, `${label} missing expected substring: ${first}`).toBeGreaterThan(-1)
  expect(secondIdx, `${label} missing expected substring: ${second}`).toBeGreaterThan(-1)
  expect(firstIdx, `${label} expected "${first}" before "${second}"`).toBeLessThan(secondIdx)
}

/** Trace the generated Windows Claude compat shim lines to verify branch decisions without cmd.exe. */
function traceWindowsClaudeEntry(
  script: string,
  env: Record<string, string | undefined>,
  implExists: boolean
): { stdout: string[]; dispatchedImpl: boolean; drainedStdin: boolean } {
  const lines = script
    .split('\r\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const stdout: string[] = []
  let dispatchedImpl = false
  let drainedStdin = false
  const isDefined = (name: string): boolean => env[name] !== undefined
  const valueOf = (name: string): string => env[name] ?? ''

  let pc = 0
  while (pc < lines.length) {
    const line = lines[pc]
    if (
      line === '@echo off' ||
      line === 'setlocal DisableDelayedExpansion' ||
      line.startsWith('set ') ||
      line.startsWith(':')
    ) {
      pc += 1
      continue
    }
    if (line === 'exit /b 0') {
      break
    }
    if (line === 'echo {}') {
      stdout.push('{}')
      pc += 1
      continue
    }
    if (
      line === 'if not defined ORCA_PANE_KEY if not defined ORCA_AGENT_PANE (echo {}& exit /b 0)'
    ) {
      if (!isDefined('ORCA_PANE_KEY') && !isDefined('ORCA_AGENT_PANE')) {
        stdout.push('{}')
        break
      }
      pc += 1
      continue
    }
    if (line === 'if not exist "%ORCA_CLAUDE_HOOK_IMPL%" goto :missing_impl') {
      if (!implExists) {
        const labelIdx = lines.indexOf(':missing_impl')
        if (labelIdx === -1) {
          throw new Error('Missing :missing_impl label in Claude Windows entry')
        }
        pc = labelIdx + 1
        continue
      }
      pc += 1
      continue
    }
    if (line === '"%ORCA_CLAUDE_HOOK_IMPL%"') {
      dispatchedImpl = true
      break
    }
    const emptyGuard = /^if "%([A-Z0-9_]+)%"=="" exit \/b 0$/.exec(line)
    if (emptyGuard) {
      if (valueOf(emptyGuard[1]) === '') {
        break
      }
      pc += 1
      continue
    }
    const nonEmptyGuard = /^if not "%([A-Z0-9_]+)%"=="" exit \/b 0$/.exec(line)
    if (nonEmptyGuard) {
      if (valueOf(nonEmptyGuard[1]) !== '') {
        break
      }
      pc += 1
      continue
    }
    if (line === WINDOWS_HOOK_STDIN_DRAIN_COMMAND) {
      drainedStdin = true
      pc += 1
      continue
    }
    throw new Error(`Unexpected line in generated Windows Claude entry: ${line}`)
  }

  return { stdout, dispatchedImpl, drainedStdin }
}

function runScriptWithHeldOpenStdin(
  scriptPath: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 2000
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('/bin/sh', [scriptPath], {
      env,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        child.kill('SIGKILL')
        reject(new Error(`Timed out waiting for ${scriptPath} to exit before stdin EOF`))
      }
    }, timeoutMs)

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.stdin.on('error', () => {
      // Expected if the script exits before reading stdin.
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      if (!settled) {
        settled = true
        reject(error)
      }
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (!settled) {
        settled = true
        child.stdin.destroy()
        resolvePromise({ code, stdout, stderr })
      }
    })
    // Keep stdin open without EOF; an outside-Orca script must exit without reading.
  })
}

function runScriptWithPayload(
  scriptPath: string,
  payload: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 5000
): Promise<{ code: number | null; stdout: string; stderr: string; stdinError: string | null }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('/bin/sh', [scriptPath], {
      env,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    let stdinError: string | null = null
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`Timed out running ${scriptPath}`))
    }, timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      stdinError = error.code ?? error.message
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolvePromise({ code, stdout, stderr, stdinError })
    })
    child.stdin.end(payload)
  })
}

async function withMockedHome<T>(sandboxRoot: string, run: () => T | Promise<T>): Promise<T> {
  const prevEnv: Record<string, string | undefined> = {}
  for (const key of ISOLATED_ENV_KEYS) {
    prevEnv[key] = process.env[key]
  }
  const nextEnv = buildIsolatedEnv(sandboxRoot)
  for (const key of ISOLATED_ENV_KEYS) {
    process.env[key] = nextEnv[key]
  }
  try {
    assertPathInsideSandbox(homedir(), sandboxRoot, 'os.homedir()')
    return await run()
  } finally {
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  }
}

describe('direct hook scripts outside Orca', () => {
  let sandboxRoot: string
  let server: Server
  let serverPort: number
  let requests: { url: string; token: string | undefined; body: URLSearchParams }[]

  beforeEach(async () => {
    sandboxRoot = mkdtempSync(join(BASE_TMPDIR, 'orca-direct-scripts-'))
    requests = []
    server = createServer(async (req, res) => {
      let raw = ''
      for await (const chunk of req.setEncoding('utf8')) {
        raw += chunk
      }
      requests.push({
        url: req.url ?? '',
        token:
          typeof req.headers['x-orca-agent-hook-token'] === 'string'
            ? req.headers['x-orca-agent-hook-token']
            : undefined,
        body: new URLSearchParams(raw)
      })
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
    })
    await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise))
    const addr = server.address()
    if (!addr || typeof addr === 'string') {
      throw new Error('Expected loopback test server port')
    }
    serverPort = addr.port
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
    // Leave mkdtempSync directories to OS/test-runner temp cleanup; never rm a directory assigned as HOME.
  })

  it.skipIf(process.platform === 'win32')(
    'exits covered POSIX direct scripts before stdin, endpoint read, or network call without invoking installers',
    async () => {
      const endpointTrapMarker = join(sandboxRoot, 'endpoint-sourced.marker')
      const endpointTrap = join(sandboxRoot, 'endpoint-trap.env')
      const fakeBin = join(sandboxRoot, 'fake-bin')
      const toolRanMarker = join(sandboxRoot, 'tool-ran.marker')
      mkdirSync(fakeBin, { recursive: true })
      writeFileSync(
        endpointTrap,
        `printf sourced > ${JSON.stringify(endpointTrapMarker)}\nORCA_AGENT_HOOK_PORT=${serverPort}\nORCA_AGENT_HOOK_TOKEN=trap-token\n`
      )
      for (const bin of ['curl', 'python3', 'python']) {
        const binPath = join(fakeBin, bin)
        writeFileSync(
          binPath,
          `#!/bin/sh\nprintf ${bin} > ${JSON.stringify(toolRanMarker)}\nexit 99\n`
        )
        chmodSync(binPath, 0o755)
      }

      // Seed external redirect sentinels to prove direct script tests never invoke installers or touch user settings.
      const externalRoot = mkdtempSync(join(BASE_TMPDIR, 'orca-external-sentinel-'))
      const externalDevinConfig = join(externalRoot, 'appdata', 'devin', 'config.json')
      const externalDshHome = join(externalRoot, 'dsh')
      const externalDshPatch = join(externalDshHome, 'cordis.patch.yml')
      const externalZcodeSettings = join(externalRoot, 'zcode-setting.json')
      mkdirSync(join(externalRoot, 'appdata', 'devin'), { recursive: true })
      mkdirSync(externalDshHome, { recursive: true })
      writeFileSync(externalDevinConfig, '{"sentinel":"devin"}\n')
      writeFileSync(externalDshPatch, 'sentinel: dsh\n')
      writeFileSync(externalZcodeSettings, '{"sentinel":"zcode"}\n')

      const prevExternal = {
        APPDATA: process.env.APPDATA,
        DSH_HOME: process.env.DSH_HOME,
        ZCODE_CLI_SETTINGS_FILE: process.env.ZCODE_CLI_SETTINGS_FILE
      }
      process.env.APPDATA = join(externalRoot, 'appdata')
      process.env.DSH_HOME = externalDshHome
      process.env.ZCODE_CLI_SETTINGS_FILE = externalZcodeSettings

      try {
        const emittedFiles: [string, string][] = [
          [
            join(sandboxRoot, 'claude-decides.sh'),
            getClaudeScript('posix', { decidesPreToolUse: true })
          ],
          [join(sandboxRoot, 'claude-compat.sh'), getClaudeScript('posix', { source: 'qoder' })],
          [join(sandboxRoot, 'claude-statusline.sh'), getManagedStatusLineScript('posix')],
          [join(sandboxRoot, 'antigravity-hook.sh'), getAntigravityScript('posix')],
          [join(sandboxRoot, 'antigravity-tui-state.sh'), getAntigravityTuiStateScript('posix')],
          [join(sandboxRoot, 'cursor-hook.sh'), getCursorScript('posix')],
          [join(sandboxRoot, 'copilot-hook.sh'), getCopilotScript('posix')],
          [join(sandboxRoot, 'command-code-hook.sh'), buildCommandCodeManagedScript('posix')],
          [join(sandboxRoot, 'gemini-hook.sh'), getGeminiScript('posix')],
          [join(sandboxRoot, 'grok-hook.sh'), getGrokManagedScript('posix')],
          [join(sandboxRoot, 'devin-hook.sh'), getDevinScript('posix')],
          [join(sandboxRoot, 'droid-hook.sh'), getDroidScript('posix')],
          [join(sandboxRoot, 'dsh-hook.sh'), getDshScript('posix')],
          [join(sandboxRoot, 'jcode-hook.sh'), getJcodeScript('posix')],
          [join(sandboxRoot, 'kimi-hook.sh'), getKimiScript('posix')],
          [join(sandboxRoot, 'kiro-hook.sh'), getKiroScript('posix')],
          [join(sandboxRoot, 'muse-hook.sh'), getMuseScript('posix')],
          [join(sandboxRoot, 'zcode-hook.sh'), getZcodeScript('posix')]
        ]
        for (const [filePath, source] of emittedFiles) {
          writeFileSync(filePath, source, { mode: 0o755 })
        }

        const directScripts: {
          name: string
          path: string
          expectedStdout: string
          acceptsScrubSafeAlias?: boolean
          extraEnv?: Record<string, string>
        }[] = [
          {
            name: 'claude-decides',
            path: join(sandboxRoot, 'claude-decides.sh'),
            expectedStdout: '{}\n',
            acceptsScrubSafeAlias: true
          },
          {
            name: 'claude-compat',
            path: join(sandboxRoot, 'claude-compat.sh'),
            expectedStdout: '{}\n',
            acceptsScrubSafeAlias: true
          },
          {
            name: 'claude-statusline',
            path: join(sandboxRoot, 'claude-statusline.sh'),
            expectedStdout: ''
          },
          {
            name: 'antigravity-stop',
            path: join(sandboxRoot, 'antigravity-hook.sh'),
            expectedStdout: '{"decision":""}\n',
            extraEnv: { ORCA_ANTIGRAVITY_EVENT: 'Stop' }
          },
          {
            name: 'antigravity-pre-tool',
            path: join(sandboxRoot, 'antigravity-hook.sh'),
            expectedStdout: '',
            extraEnv: { ORCA_ANTIGRAVITY_EVENT: 'PreToolUse' }
          },
          {
            name: 'antigravity-post-tool',
            path: join(sandboxRoot, 'antigravity-hook.sh'),
            expectedStdout: '{}\n',
            extraEnv: { ORCA_ANTIGRAVITY_EVENT: 'PostToolUse' }
          },
          {
            name: 'antigravity-tui-state',
            path: join(sandboxRoot, 'antigravity-tui-state.sh'),
            expectedStdout: ''
          },
          {
            name: 'cursor-before-submit',
            path: join(sandboxRoot, 'cursor-hook.sh'),
            expectedStdout: '{"continue":true}\n',
            extraEnv: { ORCA_CURSOR_HOOK_RESPONSE: '{"continue":true}' }
          },
          {
            name: 'cursor-default',
            path: join(sandboxRoot, 'cursor-hook.sh'),
            expectedStdout: '{}\n'
          },
          {
            name: 'copilot',
            path: join(sandboxRoot, 'copilot-hook.sh'),
            expectedStdout: '{}\n',
            extraEnv: { ORCA_COPILOT_HOOK_EVENT: 'PostToolUse' }
          },
          {
            name: 'command-code',
            path: join(sandboxRoot, 'command-code-hook.sh'),
            expectedStdout: '',
            acceptsScrubSafeAlias: true
          },
          { name: 'gemini', path: join(sandboxRoot, 'gemini-hook.sh'), expectedStdout: '{}\n' },
          { name: 'grok', path: join(sandboxRoot, 'grok-hook.sh'), expectedStdout: '' },
          { name: 'devin', path: join(sandboxRoot, 'devin-hook.sh'), expectedStdout: '' },
          { name: 'droid', path: join(sandboxRoot, 'droid-hook.sh'), expectedStdout: '' },
          {
            name: 'dsh',
            path: join(sandboxRoot, 'dsh-hook.sh'),
            expectedStdout: '',
            acceptsScrubSafeAlias: true
          },
          {
            name: 'jcode-pre-tool',
            path: join(sandboxRoot, 'jcode-hook.sh'),
            expectedStdout: '',
            extraEnv: { JCODE_HOOK_EVENT: 'pre_tool', JCODE_HOOK_PAYLOAD: '{"tool":"bash"}' }
          },
          {
            name: 'jcode-post-tool',
            path: join(sandboxRoot, 'jcode-hook.sh'),
            expectedStdout: '',
            extraEnv: { JCODE_HOOK_EVENT: 'post_tool', JCODE_HOOK_PAYLOAD: '{"tool":"bash"}' }
          },
          { name: 'kimi', path: join(sandboxRoot, 'kimi-hook.sh'), expectedStdout: '' },
          { name: 'kiro', path: join(sandboxRoot, 'kiro-hook.sh'), expectedStdout: '' },
          { name: 'muse', path: join(sandboxRoot, 'muse-hook.sh'), expectedStdout: '' },
          { name: 'zcode', path: join(sandboxRoot, 'zcode-hook.sh'), expectedStdout: '' }
        ]

        const baseOutsideEnv = {
          PATH: `${fakeBin}:/usr/bin:/bin`,
          ORCA_AGENT_HOOK_ENDPOINT: endpointTrap,
          ORCA_AGENT_HOOK_PORT: String(serverPort),
          ORCA_AGENT_HOOK_TOKEN: 'outside-token',
          ORCA_AGENT_HOOK_ENV: 'production',
          ORCA_AGENT_HOOK_VERSION: '1'
        }

        for (const entry of directScripts) {
          // Absent pane key, empty pane key, and missing HOME must all exit before reading stdin or endpoint.
          for (const variant of [
            {},
            { ORCA_PANE_KEY: '' },
            { HOME: undefined },
            ...(!entry.acceptsScrubSafeAlias ? [{ ORCA_AGENT_PANE: 'foreign-pane' }] : [])
          ]) {
            const env = buildIsolatedEnv(sandboxRoot, {
              ...baseOutsideEnv,
              ...entry.extraEnv,
              ...variant
            })
            const result = await runScriptWithHeldOpenStdin(entry.path, env)
            expect(result.code, `${entry.name} stderr: ${result.stderr}`).toBe(0)
            expect(result.stdout, entry.name).toBe(entry.expectedStdout)
            expect(result.stderr, entry.name).toBe('')
          }
        }

        expect(existsSync(endpointTrapMarker)).toBe(false)
        expect(existsSync(toolRanMarker)).toBe(false)
        expect(requests).toEqual([])
        expect(readFileSync(externalDevinConfig, 'utf8')).toBe('{"sentinel":"devin"}\n')
        expect(readFileSync(externalDshPatch, 'utf8')).toBe('sentinel: dsh\n')
        expect(readFileSync(externalZcodeSettings, 'utf8')).toBe('{"sentinel":"zcode"}\n')
      } finally {
        for (const [key, value] of Object.entries(prevExternal)) {
          if (value === undefined) {
            delete process.env[key]
          } else {
            process.env[key] = value
          }
        }
      }
    }
  )

  it.skipIf(process.platform === 'win32')(
    'preserves in-pane delivery with rotated endpoints, scrub-safe alias admission, and script refresh convergence',
    async () => {
      const endpointFile = join(sandboxRoot, 'endpoint.env')
      writeFileSync(
        endpointFile,
        `ORCA_AGENT_HOOK_PORT=${serverPort}\nORCA_AGENT_HOOK_TOKEN=rotated-token\nORCA_AGENT_HOOK_ENV=production\nORCA_AGENT_HOOK_VERSION=1\n`
      )

      const claudePath = join(sandboxRoot, 'claude-hook.sh')
      writeFileSync(claudePath, getClaudeScript('posix', { decidesPreToolUse: true }), {
        mode: 0o755
      })
      const claudeRes = await runScriptWithPayload(
        claudePath,
        '{"hook_event_name":"Stop"}',
        buildIsolatedEnv(sandboxRoot, {
          ORCA_AGENT_PANE: 'tab-1:scrubbed-pane',
          ORCA_AGENT_HOOK_ENDPOINT: endpointFile,
          ORCA_AGENT_HOOK_PORT: '1',
          ORCA_AGENT_HOOK_TOKEN: 'stale-token'
        })
      )
      expect(claudeRes.code).toBe(0)
      expect(claudeRes.stdout).toBe('{}\n')
      expect(requests).toHaveLength(1)
      expect(requests[0].url).toBe('/hook/claude')
      expect(requests[0].token).toBe('rotated-token')
      expect(requests[0].body.get('paneKey')).toBe('tab-1:scrubbed-pane')

      // Refresh converges stale scripts to the current guarded content, is idempotent, and leaves absent scripts absent.
      await withMockedHome(sandboxRoot, async () => {
        const jcodeScriptPath = getJcodeManagedScriptPath()
        const absentDevinScriptPath = getDevinManagedScriptPath()
        assertPathInsideSandbox(jcodeScriptPath, sandboxRoot, 'jcodeScriptPath')
        assertPathInsideSandbox(absentDevinScriptPath, sandboxRoot, 'absentDevinScriptPath')
        mkdirSync(join(sandboxRoot, '.orca', 'agent-hooks'), { recursive: true })
        writeFileSync(jcodeScriptPath, '#!/bin/sh\n# stale pre-guard script\nexit 0\n', {
          mode: 0o755
        })

        await jcodeHookService.refreshManagedScripts()
        await devinHookService.refreshManagedScripts()

        const refreshed = readFileSync(jcodeScriptPath, 'utf8')
        expectOrderedSubstrings(
          refreshed,
          '[ -n "${ORCA_PANE_KEY-}" ] || exit 0',
          'ORCA_AGENT_HOOK_ENDPOINT',
          'refreshed jcode script'
        )
        expect(existsSync(absentDevinScriptPath)).toBe(false)

        await jcodeHookService.refreshManagedScripts()
        expect(readFileSync(jcodeScriptPath, 'utf8')).toBe(refreshed)
      })
    }
  )

  it.skipIf(process.platform === 'win32')(
    'leaves Codex POSIX and Windows generated scripts unchanged (Codex is gated separately)',
    async () => {
      const codexPosix = getCodexScript('posix')
      expect(codexPosix).not.toContain('[ -n "${ORCA_PANE_KEY-}" ] || exit 0')
      expect(codexPosix.startsWith('#!/bin/sh\npayload=$(')).toBe(true)

      // Prove Codex POSIX script still drains a 512 KiB stdin payload outside Orca without EPIPE.
      const codexPath = join(sandboxRoot, 'codex-hook.sh')
      writeFileSync(codexPath, codexPosix, { mode: 0o755 })
      const largePayload = JSON.stringify({
        hook_event_name: 'PostToolUse',
        tool_response: 'x'.repeat(512 * 1024)
      })
      const codexRes = await runScriptWithPayload(
        codexPath,
        largePayload,
        buildIsolatedEnv(sandboxRoot)
      )
      expect(codexRes.code).toBe(0)
      expect(codexRes.stdinError).toBeNull()

      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
      const codexWin = getCodexScript('local')
      expect(codexWin).not.toContain('if not defined ORCA_PANE_KEY exit /b 0')
      expectOrderedSubstrings(
        codexWin,
        WINDOWS_HOOK_ENDPOINT_LOAD_COMMAND,
        'if "%ORCA_PANE_KEY%"=="" exit /b 0',
        'codex windows script'
      )
    }
  )

  it('orders pane admission before endpoint load and child dispatch in covered Windows .cmd scripts', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')

    const scriptsWithEndpointLoad: [
      string,
      string,
      { scrubSafe?: boolean; replyBefore?: string }
    ][] = [
      ['claude-impl', getClaudeScript('local'), { scrubSafe: true, replyBefore: 'echo {}' }],
      ['claude-statusline', getManagedStatusLineScript('local'), {}],
      [
        'antigravity-core',
        getAntigravityScript('local', 'C:\\Orca\\orca.exe'),
        { replyBefore: 'echo {"decision":""}' }
      ],
      ['antigravity-tui-state', getAntigravityTuiStateScript('local', 'C:\\Orca\\orca.exe'), {}],
      ['command-code', buildCommandCodeManagedScript('local'), {}],
      ['copilot', getCopilotScript('local'), { replyBefore: 'echo {}' }],
      ['cursor', getCursorScript('local'), { replyBefore: 'ORCA_CURSOR_HOOK_RESPONSE' }],
      ['devin', getDevinScript('local'), {}],
      ['droid', getDroidScript('local'), {}],
      ['dsh', getDshScript('local'), { scrubSafe: true }],
      ['gemini', getGeminiScript('local'), { replyBefore: 'echo {}' }],
      ['grok', buildWindowsGrokHookScript(), {}],
      ['jcode', getJcodeScript('local'), {}],
      ['kimi', getKimiScript('local'), {}],
      ['kiro', getKiroScript('local'), {}],
      ['muse', getMuseScript('local'), {}],
      ['zcode', getZcodeScript('local'), {}]
    ]

    for (const [name, script, opts] of scriptsWithEndpointLoad) {
      expectOrderedSubstrings(
        script,
        'if not defined ORCA_PANE_KEY exit /b 0',
        WINDOWS_HOOK_ENDPOINT_LOAD_COMMAND,
        name
      )
      if (opts.scrubSafe) {
        expectOrderedSubstrings(
          script,
          'if not defined ORCA_PANE_KEY if defined ORCA_AGENT_PANE',
          'if not defined ORCA_PANE_KEY exit /b 0',
          `${name} scrub-safe alias restore`
        )
      }
      if (opts.replyBefore) {
        expectOrderedSubstrings(
          script,
          opts.replyBefore,
          'if not defined ORCA_PANE_KEY exit /b 0',
          `${name} neutral reply`
        )
      }
      expect(script, `${name} should not duplicate ORCA_PANE_KEY guard`).not.toContain(
        'if "%ORCA_PANE_KEY%"=="" exit /b 0'
      )
    }

    // Antigravity and Cursor Windows wrappers gate outside Orca with exact neutral replies before statting core .cmd.
    const agyStop = getAntigravityWindowsWrapperScript('Stop')
    expectOrderedSubstrings(
      agyStop,
      'if not defined ORCA_PANE_KEY (echo {"decision":""}& exit /b 0)',
      'if not exist "%ORCA_ANTIGRAVITY_CORE%"',
      'antigravity Stop wrapper'
    )
    const agyPreTool = getAntigravityWindowsWrapperScript('PreToolUse')
    expectOrderedSubstrings(
      agyPreTool,
      'if not defined ORCA_PANE_KEY exit /b 0',
      'if not exist "%ORCA_ANTIGRAVITY_CORE%"',
      'antigravity PreToolUse wrapper'
    )
    const agyPostTool = getAntigravityWindowsWrapperScript('PostToolUse')
    expectOrderedSubstrings(
      agyPostTool,
      'if not defined ORCA_PANE_KEY (echo {}& exit /b 0)',
      'if not exist "%ORCA_ANTIGRAVITY_CORE%"',
      'antigravity PostToolUse wrapper'
    )
    const cursorPrompt = getCursorWindowsPromptWrapperScript()
    expectOrderedSubstrings(
      cursorPrompt,
      'if not defined ORCA_PANE_KEY (echo {"continue":true}& exit /b 0)',
      'if not exist "%ORCA_CURSOR_HOOK_CORE%"',
      'cursor beforeSubmitPrompt wrapper'
    )
  })

  it('keeps Claude Windows entry alias admission for dispatch while requiring canonical ORCA_PANE_KEY to drain at missing_impl', () => {
    const claudeEntry = getWindowsClaudeHookEntry()
    expectOrderedSubstrings(
      claudeEntry,
      'if not defined ORCA_PANE_KEY if not defined ORCA_AGENT_PANE (echo {}& exit /b 0)',
      'if not exist "%ORCA_CLAUDE_HOOK_IMPL%" goto :missing_impl',
      'claude windows entry early exit'
    )
    const missingImplSection = claudeEntry.slice(claudeEntry.indexOf(':missing_impl'))
    expectOrderedSubstrings(
      missingImplSection,
      'if "%ORCA_PANE_KEY%"=="" exit /b 0',
      WINDOWS_HOOK_STDIN_DRAIN_COMMAND,
      'claude windows entry missing_impl canonical guard'
    )

    // Outside Orca (neither pane key nor alias): exits immediately before impl check or drain.
    expect(
      traceWindowsClaudeEntry(
        claudeEntry,
        { ORCA_AGENT_HOOK_PORT: '4321', ORCA_AGENT_HOOK_TOKEN: 't' },
        false
      )
    ).toEqual({ stdout: ['{}'], dispatchedImpl: false, drainedStdin: false })

    // Alias-only with existing implementation: admitted to dispatch so impl can restore ORCA_PANE_KEY.
    expect(
      traceWindowsClaudeEntry(
        claudeEntry,
        { ORCA_AGENT_PANE: 'p', ORCA_AGENT_HOOK_PORT: '4321', ORCA_AGENT_HOOK_TOKEN: 't' },
        true
      )
    ).toEqual({ stdout: [], dispatchedImpl: true, drainedStdin: false })

    // Alias-only with missing implementation and coordinates present: emits {} and exits immediately without more.com.
    expect(
      traceWindowsClaudeEntry(
        claudeEntry,
        { ORCA_AGENT_PANE: 'p', ORCA_AGENT_HOOK_PORT: '4321', ORCA_AGENT_HOOK_TOKEN: 't' },
        false
      )
    ).toEqual({ stdout: ['{}'], dispatchedImpl: false, drainedStdin: false })

    // Canonical pane with missing implementation and coordinates present: emits {} and drains stdin via more.com.
    expect(
      traceWindowsClaudeEntry(
        claudeEntry,
        { ORCA_PANE_KEY: 'p', ORCA_AGENT_HOOK_PORT: '4321', ORCA_AGENT_HOOK_TOKEN: 't' },
        false
      )
    ).toEqual({ stdout: ['{}'], dispatchedImpl: false, drainedStdin: true })

    // Canonical pane inside a Claude background job: emits {} and skips more.com.
    expect(
      traceWindowsClaudeEntry(
        claudeEntry,
        {
          ORCA_PANE_KEY: 'p',
          ORCA_AGENT_HOOK_PORT: '4321',
          ORCA_AGENT_HOOK_TOKEN: 't',
          CLAUDE_JOB_DIR: 'C:\\tmp\\job'
        },
        false
      )
    ).toEqual({ stdout: ['{}'], dispatchedImpl: false, drainedStdin: false })
  })
})
