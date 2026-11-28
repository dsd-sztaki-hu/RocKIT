// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import * as os from 'os'
import {
  ACP_V1_INITIALIZE_PARAMS,
  ACP_V2_INITIALIZE_PARAMS,
  AcpAgentLaunchConfig,
  isProtocolVersionRejection,
} from './acp-agent-adapter'
import { JsonRpcChildProcess, JsonRpcResponseError } from './json-rpc-child-process'

/**
 * Bounded connect-time validation of an explicitly configured ACP launch
 * (#27724): negotiate `initialize` exactly like the shared client would and
 * read the peer's own MCP advertisement from the wire — no name or version
 * guessing from the executable.
 *
 * The probe is deliberately narrower than a session: it sends only the
 * version-negotiation `initialize` requests (v2 first; a fresh v1 connection
 * on a version rejection or downgrade, mirroring the shared client), makes
 * no model calls, sends no prompt, creates no session, and writes nothing —
 * the process runs in a temporary working directory and is hard-killed
 * synchronously once the negotiation answered (or the bound expired).
 */
export interface AcpLaunchProbeOptions {
  /** Bound for a single initialize answer. Defaults to 10s. */
  readonly timeoutMs?: number
  /** Working directory for the probed process. Defaults to the OS temp dir. */
  readonly cwd?: string
}

export type AcpLaunchProbeResult =
  | { supported: true; wireVersion: 1 | 2 }
  | { supported: false; reason: string }

/** How long the probe waits for one initialize answer. */
export const DEFAULT_ACP_LAUNCH_PROBE_TIMEOUT_MS = 10000

/**
 * Probes one launch configuration's negotiated MCP advertisement. Always
 * resolves (never throws): a launch that cannot answer initialize in time is
 * reported as unsupported with the concrete reason, so callers can gate on
 * the result without a probe failure becoming a chat error.
 */
export async function probeAcpLaunchMcpSupport(
  launch: AcpAgentLaunchConfig,
  options: AcpLaunchProbeOptions = {},
): Promise<AcpLaunchProbeResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_ACP_LAUNCH_PROBE_TIMEOUT_MS
  const cwd = options.cwd ?? os.tmpdir()
  const env: NodeJS.ProcessEnv = { ...process.env, ...launch.env }
  const connect = (): JsonRpcChildProcess =>
    new JsonRpcChildProcess(launch.command, [...launch.args], launch.processCwd ?? cwd, env)
  const initialize = async (
    rpc: JsonRpcChildProcess,
    params: Record<string, unknown>,
  ): Promise<Record<string, any>> => {
    const initialized = (await rpc.request('initialize', params, { timeoutMs })) as Record<
      string,
      any
    >
    if (!initialized || typeof initialized.protocolVersion !== 'number') {
      throw new Error('the initialize response carried no protocol version')
    }
    return initialized
  }
  const advertisement = (initialized: Record<string, any>, wireVersion: 1 | 2): boolean => {
    // The same advertisement check the shared client enforces at connect
    // time (`assertRequiredSessionMcpSupport`): the probe result and the
    // runtime guard can never disagree.
    const capabilities =
      (wireVersion === 2 ? initialized.capabilities : initialized.agentCapabilities) ?? {}
    return wireVersion === 2
      ? Boolean(
          capabilities?.session?.mcp &&
            (capabilities.session.mcp.stdio || capabilities.session.mcp.http),
        )
      : capabilities?.mcpCapabilities?.http === true
  }
  let rpc: JsonRpcChildProcess | undefined
  try {
    rpc = connect()
    let initialized: Record<string, any> | undefined
    let v2Failure: string | undefined
    try {
      initialized = await initialize(rpc, ACP_V2_INITIALIZE_PARAMS)
    } catch (error) {
      if (error instanceof JsonRpcResponseError && isProtocolVersionRejection(error)) {
        // The only peer answer that justifies a fresh v1 connection.
        v2Failure = error.message
      } else {
        return {
          supported: false,
          reason:
            error instanceof JsonRpcResponseError
              ? `the entry point rejected the ACP v2 handshake: ${error.message}`
              : error instanceof Error
                ? error.message
                : String(error),
        }
      }
    }
    if (!initialized || initialized.protocolVersion !== 2) {
      // The peer negotiated down to v1 (or rejected v2): continue on a
      // fresh connection so it receives the v1 client metadata, exactly
      // like the shared client's negotiation.
      rpc.killTreeSync()
      rpc = connect()
      try {
        initialized = await initialize(rpc, ACP_V1_INITIALIZE_PARAMS)
      } catch (error) {
        const v1Reason = error instanceof Error ? error.message : String(error)
        return {
          supported: false,
          reason: v2Failure
            ? `could not negotiate ACP v1 or v2 (v2 attempt: ${v2Failure}; v1 attempt: ${v1Reason})`
            : v1Reason,
        }
      }
    }
    if (initialized.protocolVersion !== 2 && initialized.protocolVersion !== 1) {
      return {
        supported: false,
        reason: `the entry point only supports ACP v${initialized.protocolVersion}`,
      }
    }
    const wireVersion: 1 | 2 = initialized.protocolVersion === 2 ? 2 : 1
    if (!advertisement(initialized, wireVersion)) {
      return {
        supported: false,
        reason:
          `the entry point negotiated ACP v${wireVersion} but does not advertise MCP server ` +
          'support on the wire, so the RO-Crate MCP servers passed in session setup would ' +
          'never reach the agent',
      }
    }
    return { supported: true, wireVersion }
  } catch (error) {
    return {
      supported: false,
      reason: error instanceof Error ? error.message : String(error),
    }
  } finally {
    // The probe owns the process: it made no session, so a synchronous
    // hard kill of its tree is the complete cleanup.
    rpc?.killTreeSync()
  }
}
