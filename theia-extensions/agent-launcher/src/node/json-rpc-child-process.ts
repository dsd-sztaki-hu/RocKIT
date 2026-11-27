// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { EventEmitter } from 'events'
import { ChildProcessWithoutNullStreams, spawn, execFileSync } from 'child_process'

export interface JsonRpcMessage {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: unknown
  result?: unknown
  error?: unknown
}

/** A JSON-RPC error response from the peer (the process itself is healthy). */
export class JsonRpcResponseError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message)
  }
}

export interface JsonRpcRequestOptions {
  /** Rejects the request when the peer does not answer within this bound. */
  timeoutMs?: number
}

/** Bounded hard-kill for the synchronous Windows tree-kill path. */
const WINDOWS_TREE_KILL_TIMEOUT_MS = 5000

/**
 * Live transports. A process `exit` hook drains this set with synchronous
 * kills: Theia's `onStop` runs synchronously and unref'd timers cannot keep
 * the event loop alive, so this hook is the guaranteed bound that owned agent
 * process trees never outlive the backend at actual application exit.
 */
const liveProcesses = new Set<JsonRpcChildProcess>()
let exitHookRegistered = false

/** Synchronously kills every live agent transport. Invoked on process exit. */
export function killAllJsonRpcProcessesForExit(): void {
  for (const rpc of [...liveProcesses]) {
    try {
      rpc.killTreeSync()
    } catch {}
  }
}

function registerExitHook(): void {
  if (exitHookRegistered || typeof process.on !== 'function') {
    return
  }
  exitHookRegistered = true
  process.on('exit', killAllJsonRpcProcessesForExit)
}

/**
 * Wraps one argument of a `cmd.exe /d /s /c` command line. Launch paths and
 * arguments never carry embedded quotes, so plain quoting is sufficient.
 */
function quoteWindowsArgument(value: string): string {
  if (!/[\s"]/.test(value)) {
    return value
  }
  return `"${value.replace(/"/g, '""')}"`
}

export interface JsonRpcLaunch {
  command: string
  args: string[]
  windowsVerbatimArguments?: boolean
}

/**
 * Resolves the real spawn invocation for a launch command. Node refuses to
 * spawn `.cmd`/`.bat` shims directly (CVE-2024-27980), so they are routed
 * through `cmd.exe /d /s /c` with explicit quoting: with `/s`, cmd strips the
 * outer quotes and runs the line verbatim, which keeps spaces in the
 * installation path and in arguments intact.
 */
export function resolveJsonRpcLaunch(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): JsonRpcLaunch {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    const line = [command, ...args].map(quoteWindowsArgument).join(' ')
    return {
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', `"${line}"`],
      windowsVerbatimArguments: true,
    }
  }
  return { command, args }
}

export class JsonRpcChildProcess extends EventEmitter {
  protected child: ChildProcessWithoutNullStreams
  protected nextId = 1
  protected stdoutBuffer = ''
  protected disposed = false
  protected pending = new Map<
    string | number,
    { resolve: (value: unknown) => void; reject: (reason: Error) => void }
  >()

  constructor(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
    super()
    registerExitHook()
    const launch = resolveJsonRpcLaunch(command, args)
    this.child = spawn(launch.command, launch.args, {
      cwd,
      detached: process.platform !== 'win32',
      env,
      shell: false,
      stdio: 'pipe',
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      // Agent processes and their children must stay invisible on Windows.
      windowsHide: true,
    })
    liveProcesses.add(this)
    this.child.stdout.on('data', (chunk: Buffer) => this.handleStdout(chunk))
    this.child.stderr.on('data', (chunk: Buffer) => this.emit('stderr', chunk.toString()))
    this.child.on('error', (error) => this.emit('error', error))
    this.child.on('exit', (code, signal) => {
      liveProcesses.delete(this)
      const error = new Error(`JSON-RPC process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`)
      for (const request of this.pending.values()) {
        request.reject(error)
      }
      this.pending.clear()
      this.emit('exit', { code, signal })
    })
  }

  request(method: string, params?: unknown, options?: JsonRpcRequestOptions): Promise<unknown> {
    const id = this.nextId++
    const message: JsonRpcMessage = { jsonrpc: '2.0', id, method }
    if (params !== undefined) {
      message.params = params
    }
    const promise = new Promise<unknown>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const clearTimer = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer)
        }
      }
      if (options?.timeoutMs && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          if (this.pending.delete(id)) {
            reject(new Error(`The agent did not answer ${method} within ${options.timeoutMs}ms.`))
          }
        }, options.timeoutMs)
        if (typeof timer.unref === 'function') {
          timer.unref()
        }
      }
      this.pending.set(id, {
        resolve: (value) => {
          clearTimer()
          resolve(value)
        },
        reject: (reason) => {
          clearTimer()
          reject(reason)
        },
      })
    })
    this.write(message)
    return promise
  }

  notify(method: string, params?: unknown): void {
    const message: JsonRpcMessage = { jsonrpc: '2.0', method }
    if (params !== undefined) {
      message.params = params
    }
    this.write(message)
  }

  respond(id: string | number | null, result: unknown): void {
    this.write({ jsonrpc: '2.0', id, result })
  }

  respondError(id: string | number | null, code: number, message: string): void {
    this.write({ jsonrpc: '2.0', id, error: { code, message } })
  }

  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true
    const error = new Error('JSON-RPC process disposed')
    for (const request of this.pending.values()) {
      request.reject(error)
    }
    this.pending.clear()
    liveProcesses.delete(this)
    const pid = this.child.pid
    if (process.platform === 'win32' && pid) {
      const taskkill = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        // The kill helper itself must not flash a console window either.
        windowsHide: true,
      })
      taskkill.on('error', () => this.child.kill())
      return
    }
    if (pid) {
      try {
        process.kill(-pid, 'SIGTERM')
      } catch {
        this.child.kill('SIGTERM')
      }
      setTimeout(() => {
        try {
          process.kill(-pid, 'SIGKILL')
        } catch {}
      }, 2000).unref()
      return
    }
    this.child.kill()
  }

  /**
   * Synchronous hard kill of the whole process tree. Safe to call from a
   * process `exit` handler: it relies only on synchronous system calls and is
   * bounded on every platform.
   */
  killTreeSync(): void {
    this.disposed = true
    const error = new Error('JSON-RPC process disposed')
    for (const request of this.pending.values()) {
      request.reject(error)
    }
    this.pending.clear()
    liveProcesses.delete(this)
    const pid = this.child.pid
    if (process.platform === 'win32' && pid) {
      try {
        execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: WINDOWS_TREE_KILL_TIMEOUT_MS,
        })
        return
      } catch {
        // Fall through to a direct kill below.
      }
    } else if (pid) {
      try {
        process.kill(-pid, 'SIGKILL')
        return
      } catch {
        // Process group gone or not a leader; fall through.
      }
    }
    try {
      this.child.kill('SIGKILL')
    } catch {}
  }

  protected write(message: JsonRpcMessage): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  protected handleStdout(chunk: Buffer): void {
    this.stdoutBuffer += chunk.toString('utf8')
    while (true) {
      const lineEnd = this.stdoutBuffer.indexOf('\n')
      if (lineEnd < 0) {
        return
      }
      const line = this.stdoutBuffer.slice(0, lineEnd).replace(/\r$/, '')
      this.stdoutBuffer = this.stdoutBuffer.slice(lineEnd + 1)
      if (!line.trim()) {
        continue
      }
      const trimmed = line.trim()
      if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
        this.emit('stderr', trimmed)
        continue
      }
      try {
        this.handleMessage(JSON.parse(trimmed) as JsonRpcMessage)
      } catch (error) {
        this.emit('stderr', trimmed)
      }
    }
  }

  protected handleMessage(message: JsonRpcMessage): void {
    if (
      message.id !== undefined &&
      message.id !== null &&
      (message.result !== undefined || message.error !== undefined)
    ) {
      const request = this.pending.get(message.id)
      if (request) {
        this.pending.delete(message.id)
        if (message.error !== undefined) {
          const error = message.error as { code?: number; message?: string; data?: unknown }
          request.reject(
            new JsonRpcResponseError(
              typeof error.code === 'number' ? error.code : -32000,
              typeof error.message === 'string' && error.message
                ? error.message
                : JSON.stringify(message.error),
              error.data,
            ),
          )
        } else {
          request.resolve(message.result)
        }
      }
      return
    }
    this.emit('message', message)
  }
}
