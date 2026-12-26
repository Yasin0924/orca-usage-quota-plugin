import { spawn, type ChildProcess } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { PublicPluginSettings, UsageSnapshot } from './protocol.ts'
import {
  DEFAULT_MAX_SNAPSHOT_BYTES,
  fitSnapshotToBudget,
  parseUsageSnapshot,
} from './snapshot.ts'

export const DEFAULT_FETCH_TIMEOUT_MS = 25_000
export const MAX_RAW_OUTPUT_BYTES = 16 * 1024 * 1024

export class FetchSourceError extends Error {
  readonly hint: string

  constructor(message: string, hint: string) {
    super(message)
    this.name = 'FetchSourceError'
    this.hint = hint
  }
}

export interface ProcessRunResult {
  stdout: string
  stderr: string
  exitCode: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  aborted: boolean
}

export interface ProcessRunner {
  run(options: {
    command: string
    args?: string[]
    shell?: boolean
    timeoutMs: number
    signal?: AbortSignal
  }): Promise<ProcessRunResult>
}

export interface FetcherDeps {
  processRunner?: ProcessRunner
  fetchFn?: typeof globalThis.fetch
  maxSnapshotBytes?: number
  timeoutMs?: number
}

export interface FetchSnapshotResult {
  snapshot: UsageSnapshot
  snapshotBytes: number
  trimmed: boolean
}

export function expandHomePath(inputPath: string): string {
  const trimmed = inputPath.trim()
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homedir(), trimmed.slice(2))
  }
  return trimmed
}

export function scrubSecret(text: string, secret?: string | null): string {
  if (!secret) return text
  const s = secret.trim()
  if (!s) return text
  return text.split(s).join('[REDACTED]')
}

export function describeSource(settings: PublicPluginSettings): string {
  if (settings.sourceMode === 'ssh') {
    const target = settings.sshTarget.trim()
    return target ? `SSH · ${target}` : 'SSH · 未配置主机'
  }
  if (settings.sourceMode === 'http') {
    const raw = settings.httpUrl.trim()
    if (!raw) return 'HTTP · 未配置地址'
    try {
      const u = new URL(raw)
      return `HTTP · ${u.host}`
    } catch {
      return 'HTTP · 地址无效'
    }
  }
  return '本机命令'
}

export function buildSshArgs(settings: PublicPluginSettings): string[] {
  const target = settings.sshTarget.trim()
  const remoteCmd = settings.remoteCommand.trim()
  if (!target) {
    throw new FetchSourceError(
      '未配置 SSH 目标主机（sshTarget 为空）',
      '请在 Orca Settings → Plugins → AI 用量与额度看板 中填写 sshTarget（如 my-orca-server 或 root@<your-server-ip>）。'
    )
  }
  if (!remoteCmd) {
    throw new FetchSourceError(
      '未配置远程采集命令（remoteCommand 为空）',
      '请在设置中填写 remoteCommand，例如：python3 /opt/orca-agent-tools/agy-usage-stats.py --json'
    )
  }

  const args: string[] = [
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'ServerAliveInterval=10',
    '-o',
    'ServerAliveCountMax=2',
  ]

  if (Number.isInteger(settings.sshPort) && settings.sshPort > 0 && settings.sshPort <= 65535) {
    args.push('-p', String(settings.sshPort))
  }

  const identity = settings.sshIdentityFile.trim()
  if (identity) {
    args.push('-i', expandHomePath(identity))
  }

  args.push('--', target, remoteCmd)
  return args
}

function diagnoseSshError(stderr: string, exitCode: number | null, timedOut: boolean): FetchSourceError {
  const clean = stderr.trim().split('\n').slice(0, 3).join(' | ')
  const lower = clean.toLowerCase()
  if (timedOut) {
    return new FetchSourceError(
      'SSH 拉取超时（超过 25 秒）',
      '请检查网络连通性（Tailscale / VPN）、目标主机负载，或在终端手动执行 ssh <target> 测试响应速度。'
    )
  }
  if (lower.includes('permission denied')) {
    return new FetchSourceError(
      `SSH 鉴权失败：${clean || 'Permission denied'}`,
      '插件以 BatchMode=yes（无密码交互）运行。请配置免密公钥登录、启动 ssh-agent，或在设置中指定 sshIdentityFile。'
    )
  }
  if (lower.includes('could not resolve hostname') || lower.includes('name or service not known')) {
    return new FetchSourceError(
      `无法解析 SSH 主机：${clean}`,
      '请检查 sshTarget 是否正确存在于 ~/.ssh/config 中，或改用 user@IP 地址。'
    )
  }
  if (lower.includes('connection refused') || lower.includes('connection timed out') || lower.includes('no route to host')) {
    return new FetchSourceError(
      `SSH 连接失败：${clean}`,
      '请确认远程主机在线、端口 sshPort 正确（若跟随 ~/.ssh/config 请设为 0），且防火墙/内网穿透正常。'
    )
  }
  if (lower.includes('host key verification failed')) {
    return new FetchSourceError(
      `SSH 主机指纹校验失败：${clean}`,
      '请先在终端手动执行一次 ssh <target> 确认并写入 ~/.ssh/known_hosts。'
    )
  }
  if (lower.includes('no such file or directory') || lower.includes('command not found')) {
    return new FetchSourceError(
      `远程命令执行失败：${clean}`,
      '请检查 remoteCommand 中的脚本路径或 python3 环境在远程主机是否存在。'
    )
  }
  return new FetchSourceError(
    `SSH 命令退出码 ${exitCode ?? 'unknown'}${clean ? `：${clean}` : ''}`,
    '请在终端测试 ssh <sshTarget> "<remoteCommand>" 检查远程脚本是否能正常输出 JSON。'
  )
}

function killProcessTree(child: ChildProcess): void {
  try {
    child.kill('SIGTERM')
  } catch {
    return
  }
  const hardKill = setTimeout(() => {
    try {
      if (child.exitCode === null && !child.killed) {
        child.kill('SIGKILL')
      }
    } catch {
      // ignore
    }
  }, 1500)
  hardKill.unref?.()
}

export const defaultProcessRunner: ProcessRunner = {
  run({ command, args = [], shell = false, timeoutMs, signal }): Promise<ProcessRunResult> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        resolve({
          stdout: '',
          stderr: '',
          exitCode: null,
          signal: null,
          timedOut: false,
          aborted: true,
        })
        return
      }

      let child: ChildProcess
      try {
        child = shell
          ? spawn(command, { shell: true, stdio: ['ignore', 'pipe', 'pipe'] })
          : spawn(command, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] })
      } catch (err) {
        reject(err)
        return
      }

      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let stdoutBytes = 0
      let stderrBytes = 0
      let timedOut = false
      let aborted = false
      let overflowed = false
      let settled = false

      const finish = (result: ProcessRunResult | Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (signal) {
          signal.removeEventListener('abort', onAbort)
        }
        if (result instanceof Error) {
          reject(result)
        } else {
          resolve(result)
        }
      }

      const onAbort = (): void => {
        aborted = true
        killProcessTree(child)
      }

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true })
      }

      const timer = setTimeout(() => {
        timedOut = true
        killProcessTree(child)
      }, timeoutMs)
      timer.unref?.()

      child.stdout?.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        stdoutBytes += buf.length
        if (stdoutBytes > MAX_RAW_OUTPUT_BYTES) {
          overflowed = true
          killProcessTree(child)
          return
        }
        stdoutChunks.push(buf)
      })

      child.stderr?.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        if (stderrBytes < 64 * 1024) {
          stderrBytes += buf.length
          stderrChunks.push(buf)
        }
      })

      child.on('error', (err) => {
        finish(err)
      })

      child.on('close', (exitCode, termSignal) => {
        if (overflowed) {
          finish(
            new FetchSourceError(
              '数据源输出体积超过 16 MiB 上限',
              '请检查采集脚本是否输出了多余日志，确保 --json 仅输出标准统计结果。'
            )
          )
          return
        }
        finish({
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          exitCode,
          signal: termSignal,
          timedOut,
          aborted,
        })
      })
    })
  },
}

async function fetchRawFromSsh(
  settings: PublicPluginSettings,
  runner: ProcessRunner,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<string> {
  const args = buildSshArgs(settings)
  let res: ProcessRunResult
  try {
    res = await runner.run({
      command: 'ssh',
      args,
      shell: false,
      timeoutMs,
      signal,
    })
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') {
      throw new FetchSourceError(
        '本机未找到 ssh 可执行文件',
        '请安装 OpenSSH 客户端（macOS/Linux 默认自带，Windows 可启用系统 OpenSSH Client），或切换为 HTTP / 本机命令模式。'
      )
    }
    throw new FetchSourceError(
      `启动 ssh 进程失败：${err instanceof Error ? err.message : String(err)}`,
      '请检查本机 SSH 环境及插件配置。'
    )
  }

  if (res.aborted) {
    throw new FetchSourceError('拉取已取消', '刷新任务已被中断。')
  }
  if (res.timedOut) {
    throw diagnoseSshError(res.stderr, res.exitCode, true)
  }
  if (res.exitCode !== 0) {
    throw diagnoseSshError(res.stderr, res.exitCode, false)
  }
  return res.stdout
}

async function fetchRawFromLocal(
  settings: PublicPluginSettings,
  runner: ProcessRunner,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<string> {
  const cmd = settings.localCommand.trim()
  if (!cmd) {
    throw new FetchSourceError(
      '未配置本机采集命令（localCommand 为空）',
      '请在 Orca Settings 中填写 localCommand，例如：python3 /opt/orca-agent-tools/agy-usage-stats.py --json'
    )
  }

  let res: ProcessRunResult
  try {
    res = await runner.run({
      command: cmd,
      shell: true,
      timeoutMs,
      signal,
    })
  } catch (err) {
    throw new FetchSourceError(
      `启动本机命令失败：${err instanceof Error ? err.message : String(err)}`,
      '请检查 localCommand 是否正确以及本机是否已安装 python3。'
    )
  }

  if (res.aborted) {
    throw new FetchSourceError('拉取已取消', '刷新任务已被中断。')
  }
  if (res.timedOut) {
    throw new FetchSourceError(
      '本机命令执行超时（超过 25 秒）',
      '请检查本机日志目录规模或手动在终端运行该命令确认耗时。'
    )
  }
  if (res.exitCode !== 0) {
    const clean = res.stderr.trim().split('\n').slice(0, 3).join(' | ')
    throw new FetchSourceError(
      `本机命令退出码 ${res.exitCode ?? 'unknown'}${clean ? `：${clean}` : ''}`,
      '请在终端直接执行 localCommand 排查脚本报错或路径问题。'
    )
  }
  return res.stdout
}

async function fetchRawFromHttp(
  settings: PublicPluginSettings,
  bearerToken: string | null,
  fetchFn: typeof globalThis.fetch,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<string> {
  const rawUrl = settings.httpUrl.trim()
  if (!rawUrl) {
    throw new FetchSourceError(
      '未配置 HTTP JSON 地址（httpUrl 为空）',
      '请在 Orca Settings → Plugins → AI 用量与额度看板 中填写只读 JSON 接口地址（http:// 或 https://）。'
    )
  }

  let parsedUrl: URL
  try {
    parsedUrl = new URL(rawUrl)
  } catch {
    throw new FetchSourceError(
      'httpUrl 不是有效的 URL',
      '请填写完整的 http:// 或 https:// 地址，例如 https://host.internal/usage.json'
    )
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new FetchSourceError(
      `不支持的 URL 协议：${parsedUrl.protocol}`,
      'HTTP 模式仅支持 http:// 或 https:// 只读接口。'
    )
  }

  const controller = new AbortController()
  let timedOut = false
  const onParentAbort = (): void => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', onParentAbort, { once: true })
  }
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  timer.unref?.()

  try {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Cache-Control': 'no-cache',
    }
    const token = bearerToken?.trim()
    if (token) {
      headers.Authorization = `Bearer ${token}`
    }

    const res = await fetchFn(parsedUrl.toString(), {
      method: 'GET',
      headers,
      signal: controller.signal,
    })

    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        throw new FetchSourceError(
          `HTTP 鉴权失败（状态码 ${res.status}）`,
          '请在看板底部的「HTTP Bearer Token」安全配置中填入有效密钥（存入系统密钥链）。'
        )
      }
      if (res.status === 404) {
        throw new FetchSourceError(
          'HTTP 接口返回 404 Not Found',
          '请检查 Orca Settings 中的 httpUrl 路径是否正确。'
        )
      }
      throw new FetchSourceError(
        `HTTP 请求失败（状态码 ${res.status} ${res.statusText || ''}）`.trim(),
        '请检查目标 HTTP 服务是否正常运行并返回 JSON。'
      )
    }

    const text = await res.text()
    if (Buffer.byteLength(text, 'utf8') > MAX_RAW_OUTPUT_BYTES) {
      throw new FetchSourceError(
        'HTTP 响应体超过 16 MiB 上限',
        '请确认接口仅返回 agy-usage-stats.py --json 格式的精简统计数据。'
      )
    }
    return text
  } catch (err) {
    if (err instanceof FetchSourceError) throw err
    if (timedOut) {
      throw new FetchSourceError(
        'HTTP 请求超时（超过 25 秒）',
        '请检查目标服务响应速度及网络/代理连通性。'
      )
    }
    if (signal?.aborted) {
      throw new FetchSourceError('拉取已取消', '刷新任务已被中断。')
    }
    const rawMsg = err instanceof Error ? err.message : String(err)
    throw new FetchSourceError(
      `HTTP 网络请求失败：${scrubSecret(rawMsg, bearerToken)}`,
      '请检查 httpUrl 域名/IP 可达性、TLS 证书及网络代理配置。'
    )
  } finally {
    clearTimeout(timer)
    if (signal) {
      signal.removeEventListener('abort', onParentAbort)
    }
  }
}

export async function fetchUsageSnapshot(
  settings: PublicPluginSettings,
  bearerToken: string | null,
  signal?: AbortSignal,
  deps: FetcherDeps = {}
): Promise<FetchSnapshotResult> {
  const runner = deps.processRunner ?? defaultProcessRunner
  const fetchFn = deps.fetchFn ?? globalThis.fetch
  const timeoutMs = deps.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
  const maxBytes = deps.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES

  let rawOutput: string
  if (settings.sourceMode === 'ssh') {
    rawOutput = await fetchRawFromSsh(settings, runner, timeoutMs, signal)
  } else if (settings.sourceMode === 'http') {
    rawOutput = await fetchRawFromHttp(settings, bearerToken, fetchFn, timeoutMs, signal)
  } else {
    rawOutput = await fetchRawFromLocal(settings, runner, timeoutMs, signal)
  }

  let parsed: UsageSnapshot
  try {
    parsed = parseUsageSnapshot(rawOutput)
  } catch (err) {
    const msg = scrubSecret(err instanceof Error ? err.message : String(err), bearerToken)
    throw new FetchSourceError(
      msg,
      '请确认远程/本机命令或 HTTP 接口输出符合 agy-usage-stats.py --json 格式，且没有在 stdout 打印额外文本。'
    )
  }

  const fitted = fitSnapshotToBudget(parsed, maxBytes)
  return {
    snapshot: fitted.snapshot,
    snapshotBytes: fitted.bytes,
    trimmed: fitted.trimmed,
  }
}
