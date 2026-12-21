import { spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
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
import { buildCommandCodeManagedScript } from '../../../command-code/command-code-managed-script'
import { getManagedScript as getCopilotScript } from '../../../copilot/copilot-managed-script'
import {
  getManagedScript as getCursorScript,
  getWindowsPromptWrapperScript as getCursorWindowsPromptWrapperScript
} from '../../../cursor/hook-script'
import { devinHookService } from '../../../devin/hook-service'
import { droidHookService } from '../../../droid/hook-service'
import { dshHookService } from '../../../dsh/hook-service'
import { getManagedScript as getGeminiScript } from '../../../gemini/hook-service'
import { getGrokManagedScript } from '../../../grok/grok-hook-script'
import { buildWindowsGrokHookScript } from '../../../grok/windows-grok-hook-script'
import { jcodeHookService } from '../../../jcode/hook-service'
import { kimiHookService } from '../../../kimi/hook-service'
import { kiroHookService } from '../../../kiro/hook-service'
import { museHookService } from '../../../muse/hook-service'
import { zcodeHookService } from '../../../zcode/hook-service'
import {
  WINDOWS_HOOK_ENDPOINT_LOAD_COMMAND,
  buildPosixHookPayloadCapture,
  buildWindowsHookCoordinateGuardLines
} from './hook-stdin-contract'

const REAL_HOME = realpathSync(homedir())
const BASE_TMPDIR = tmpdir()

function assertIsolatedHomeEnv(env: NodeJS.ProcessEnv, sandboxRoot: string): void {
  const canonicalSandbox = realpathSync(sandboxRoot)
  for (const key of ['HOME', 'USERPROFILE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR'] as const) {
    const value = env[key]
    if (!value) {
      continue
    }
    const resolved = existsSync(value) ? realpathSync(value) : resolve(value)
    if (resolved === REAL_HOME) {
      throw new Error(`Refusing to run hook script test with ${key} resolving to real home`)
    }
    if (resolved !== canonicalSandbox && !resolved.startsWith(`${canonicalSandbox}/`)) {
      throw new Error(`Refusing to run hook script test with ${key} outside sandbox: ${resolved}`)
    }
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
    TMPDIR: sandboxRoot,
    TEMP: sandboxRoot,
    ...overrides
  }
  assertIsolatedHomeEnv(env, sandboxRoot)
  return env
}

function runScriptWithHeldOpenStdin(
  scriptPath: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 2000
): Promise<{ code: number | null; stdout: string; stderr: string; stdinUnread: boolean }> {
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
        // Close our write end only after the child has already exited.
        const stdinUnread = !child.stdin.destroyed
        child.stdin.destroy()
        resolvePromise({ code, stdout, stderr, stdinUnread })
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
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('/bin/sh', [scriptPath], {
      env,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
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
    child.stdin.on('error', () => {
      // Expected if the script exits early.
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolvePromise({ code, stdout, stderr })
    })
    child.stdin.end(payload)
  })
}

async function withMockedHome<T>(sandboxRoot: string, run: () => T | Promise<T>): Promise<T> {
  const prevEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    CODEX_HOME: process.env.CODEX_HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    TMPDIR: process.env.TMPDIR,
    TEMP: process.env.TEMP,
    JCODE_HOME: process.env.JCODE_HOME,
    KIMI_CODE_HOME: process.env.KIMI_CODE_HOME,
    KIRO_HOME: process.env.KIRO_HOME,
    FACTORY_HOME_OVERRIDE: process.env.FACTORY_HOME_OVERRIDE,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME
  }
  const nextEnv = buildIsolatedEnv(sandboxRoot, {
    JCODE_HOME: join(sandboxRoot, '.jcode'),
    KIMI_CODE_HOME: join(sandboxRoot, '.kimi-code'),
    KIRO_HOME: join(sandboxRoot, '.kiro'),
    FACTORY_HOME_OVERRIDE: sandboxRoot,
    XDG_CONFIG_HOME: join(sandboxRoot, '.config')
  })
  Object.assign(process.env, nextEnv)
  try {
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
    if (sandboxRoot.startsWith(BASE_TMPDIR) && sandboxRoot !== REAL_HOME) {
      rmSync(sandboxRoot, { recursive: true, force: true })
    }
  })

  it('puts pane exit before reader prelude in buildPosixHookPayloadCapture and splits Windows coordinate guards', () => {
    const capture = buildPosixHookPayloadCapture('exit', {
      reader: 'fake_reader',
      prelude: ['prelude_var=1']
    })
    expect(capture[0]).toBe('[ -n "${ORCA_PANE_KEY-}" ] || exit 0')
    expect(capture[1]).toBe('prelude_var=1')
    expect(buildWindowsHookCoordinateGuardLines()).toEqual([
      'if "%ORCA_AGENT_HOOK_PORT%"=="" exit /b 0',
      'if "%ORCA_AGENT_HOOK_TOKEN%"=="" exit /b 0'
    ])
  })

  it.skipIf(process.platform === 'win32')(
    'exits every generated POSIX direct script before stdin, endpoint read, or network call outside Orca',
    async () => {
      const hookDir = join(sandboxRoot, '.orca', 'agent-hooks')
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

      // Materialize service-owned scripts through their real installers inside the isolated sandbox.
      await withMockedHome(sandboxRoot, async () => {
        devinHookService.install()
        droidHookService.install()
        await dshHookService.install()
        jcodeHookService.install()
        kimiHookService.install()
        kiroHookService.install()
        museHookService.install()
        zcodeHookService.install()
      })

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
        { name: 'devin', path: join(hookDir, 'devin-hook.sh'), expectedStdout: '' },
        { name: 'droid', path: join(hookDir, 'droid-hook.sh'), expectedStdout: '' },
        {
          name: 'dsh',
          path: join(hookDir, 'dsh-hook.sh'),
          expectedStdout: '',
          acceptsScrubSafeAlias: true
        },
        {
          name: 'jcode-pre-tool',
          path: join(hookDir, 'jcode-hook.sh'),
          expectedStdout: '',
          extraEnv: { JCODE_HOOK_EVENT: 'pre_tool', JCODE_HOOK_PAYLOAD: '{"tool":"bash"}' }
        },
        {
          name: 'jcode-post-tool',
          path: join(hookDir, 'jcode-hook.sh'),
          expectedStdout: '',
          extraEnv: { JCODE_HOOK_EVENT: 'post_tool', JCODE_HOOK_PAYLOAD: '{"tool":"bash"}' }
        },
        { name: 'kimi', path: join(hookDir, 'kimi-hook.sh'), expectedStdout: '' },
        { name: 'kiro', path: join(hookDir, 'kiro-hook.sh'), expectedStdout: '' },
        { name: 'muse', path: join(hookDir, 'muse-hook.sh'), expectedStdout: '' },
        { name: 'zcode', path: join(hookDir, 'zcode-hook.sh'), expectedStdout: '' }
      ]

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
        [join(sandboxRoot, 'grok-hook.sh'), getGrokManagedScript('posix')]
      ]
      for (const [filePath, source] of emittedFiles) {
        writeFileSync(filePath, source, { mode: 0o755 })
      }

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
        const jcodeScriptPath = join(sandboxRoot, '.orca', 'agent-hooks', 'jcode-hook.sh')
        const absentDevinScriptPath = join(sandboxRoot, '.orca', 'agent-hooks', 'devin-hook.sh')
        mkdirSync(join(sandboxRoot, '.orca', 'agent-hooks'), { recursive: true })
        writeFileSync(jcodeScriptPath, '#!/bin/sh\n# stale pre-guard script\nexit 0\n', {
          mode: 0o755
        })

        await jcodeHookService.refreshManagedScripts()
        await devinHookService.refreshManagedScripts()

        const refreshed = readFileSync(jcodeScriptPath, 'utf8')
        expect(refreshed).toContain('[ -n "${ORCA_PANE_KEY-}" ] || exit 0')
        expect(refreshed.indexOf('[ -n "${ORCA_PANE_KEY-}" ] || exit 0')).toBeLessThan(
          refreshed.indexOf('ORCA_AGENT_HOOK_ENDPOINT')
        )
        expect(existsSync(absentDevinScriptPath)).toBe(false)

        await jcodeHookService.refreshManagedScripts()
        expect(readFileSync(jcodeScriptPath, 'utf8')).toBe(refreshed)
      })
    }
  )

  it('orders pane admission before endpoint load and child dispatch in every Windows .cmd script', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')

    const hookDir = join(sandboxRoot, '.orca', 'agent-hooks')
    await withMockedHome(sandboxRoot, async () => {
      devinHookService.install()
      droidHookService.install()
      await dshHookService.install()
      jcodeHookService.install()
      kimiHookService.install()
      kiroHookService.install()
      museHookService.install()
      zcodeHookService.install()
    })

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
      ['devin', readFileSync(join(hookDir, 'devin-hook.cmd'), 'utf8'), {}],
      ['droid', readFileSync(join(hookDir, 'droid-hook.cmd'), 'utf8'), {}],
      ['dsh', readFileSync(join(hookDir, 'dsh-hook.cmd'), 'utf8'), { scrubSafe: true }],
      ['gemini', getGeminiScript('local'), { replyBefore: 'echo {}' }],
      ['grok', buildWindowsGrokHookScript(), {}],
      ['jcode', readFileSync(join(hookDir, 'jcode-hook.cmd'), 'utf8'), {}],
      ['kimi', readFileSync(join(hookDir, 'kimi-hook.cmd'), 'utf8'), {}],
      ['kiro', readFileSync(join(hookDir, 'kiro-hook.cmd'), 'utf8'), {}],
      ['muse', readFileSync(join(hookDir, 'muse-hook.cmd'), 'utf8'), {}],
      ['zcode', readFileSync(join(hookDir, 'zcode-hook.cmd'), 'utf8'), {}]
    ]

    for (const [name, script, opts] of scriptsWithEndpointLoad) {
      const paneIdx = script.indexOf('if not defined ORCA_PANE_KEY exit /b 0')
      const endpointIdx = script.indexOf(WINDOWS_HOOK_ENDPOINT_LOAD_COMMAND)
      expect(paneIdx, `${name} missing pane early exit`).toBeGreaterThan(-1)
      expect(endpointIdx, `${name} missing endpoint load`).toBeGreaterThan(-1)
      expect(paneIdx, `${name} must guard pane before endpoint load`).toBeLessThan(endpointIdx)
      if (opts.scrubSafe) {
        const restoreIdx = script.indexOf('if not defined ORCA_PANE_KEY if defined ORCA_AGENT_PANE')
        expect(
          restoreIdx,
          `${name} must restore scrub-safe alias before pane exit`
        ).toBeGreaterThan(-1)
        expect(restoreIdx).toBeLessThan(paneIdx)
      }
      if (opts.replyBefore) {
        const replyIdx = script.indexOf(opts.replyBefore)
        expect(replyIdx, `${name} must print neutral reply before pane exit`).toBeGreaterThan(-1)
        expect(replyIdx).toBeLessThan(paneIdx)
      }
      expect(script, `${name} should not duplicate ORCA_PANE_KEY guard`).not.toContain(
        'if "%ORCA_PANE_KEY%"=="" exit /b 0'
      )
    }

    // Claude compat shim gates outside Orca before statting claude-hook-impl.cmd while preserving in-pane missing_impl drain.
    const claudeEntry = getWindowsClaudeHookEntry()
    const claudeEntryPane = claudeEntry.indexOf(
      'if not defined ORCA_PANE_KEY if not defined ORCA_AGENT_PANE (echo {}& exit /b 0)'
    )
    expect(claudeEntryPane).toBeGreaterThan(-1)
    expect(claudeEntryPane).toBeLessThan(
      claudeEntry.indexOf('if not exist "%ORCA_CLAUDE_HOOK_IMPL%"')
    )
    expect(claudeEntry).toContain(':missing_impl')
    expect(claudeEntry).toContain('more.com')

    // Antigravity and Cursor Windows wrappers gate outside Orca with exact neutral replies before statting core .cmd.
    const agyStop = getAntigravityWindowsWrapperScript('Stop')
    expect(
      agyStop.indexOf('if not defined ORCA_PANE_KEY (echo {"decision":""}& exit /b 0)')
    ).toBeLessThan(agyStop.indexOf('if not exist "%ORCA_ANTIGRAVITY_CORE%"'))
    const agyPreTool = getAntigravityWindowsWrapperScript('PreToolUse')
    expect(agyPreTool.indexOf('if not defined ORCA_PANE_KEY exit /b 0')).toBeLessThan(
      agyPreTool.indexOf('if not exist "%ORCA_ANTIGRAVITY_CORE%"')
    )
    const agyPostTool = getAntigravityWindowsWrapperScript('PostToolUse')
    expect(agyPostTool.indexOf('if not defined ORCA_PANE_KEY (echo {}& exit /b 0)')).toBeLessThan(
      agyPostTool.indexOf('if not exist "%ORCA_ANTIGRAVITY_CORE%"')
    )
    const cursorPrompt = getCursorWindowsPromptWrapperScript()
    expect(
      cursorPrompt.indexOf('if not defined ORCA_PANE_KEY (echo {"continue":true}& exit /b 0)')
    ).toBeLessThan(cursorPrompt.indexOf('if not exist "%ORCA_CURSOR_HOOK_CORE%"'))
  })
})
