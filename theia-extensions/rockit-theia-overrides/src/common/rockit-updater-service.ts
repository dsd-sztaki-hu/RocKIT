// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

export const rockitUpdaterServicePath = '/services/rockit-updater'
export const RockitUpdaterService = Symbol('RockitUpdaterService')

export interface RockitUpdateStatus {
  phase: 'idle' | 'checking' | 'downloading' | 'restarting' | 'current' | 'error'
  version?: string
  progress?: number
  detail?: string
}

export interface RockitUpdaterService {
  getStatus(): Promise<RockitUpdateStatus>
  startUpdate(): Promise<void>
}
