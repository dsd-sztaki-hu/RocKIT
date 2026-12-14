// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { app } from '@theia/core/electron-shared/electron'
import { ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application'
import { injectable } from '@theia/core/shared/inversify'
import { autoUpdater } from 'electron-updater'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import {
  RockitUpdaterService,
  RockitUpdateStatus,
} from '../common/rockit-updater-service'
import { isNewerVersion } from '../common/version-comparison'

@injectable()
export class RockitUpdaterServiceImpl
  implements RockitUpdaterService, ElectronMainApplicationContribution
{
  protected status: RockitUpdateStatus = { phase: 'idle' }
  protected activeUpdate: Promise<void> | undefined

  onStart(): void {
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = false
    autoUpdater.on('download-progress', (progress) => {
      this.status = {
        ...this.status,
        phase: 'downloading',
        progress: Math.round(progress.percent),
      }
    })
    autoUpdater.on('error', (error) => {
      this.status = { phase: 'error', detail: error.message }
    })
  }

  async getStatus(): Promise<RockitUpdateStatus> {
    return this.status
  }

  startUpdate(): Promise<void> {
    if (this.activeUpdate) {
      return this.activeUpdate
    }
    this.activeUpdate = this.doUpdate().finally(() => {
      this.activeUpdate = undefined
    })
    return this.activeUpdate
  }

  protected async doUpdate(): Promise<void> {
    try {
      if (!app.isPackaged || !this.isSupportedInstallation()) {
        this.status = {
          phase: 'error',
          detail: 'Automatic updates are unavailable for this installation. Use the GitHub Releases page.',
        }
        return
      }

      this.status = { phase: 'checking' }
      const result = await autoUpdater.checkForUpdates()
      const version = result?.updateInfo.version
      if (!version || !isNewerVersion(version, app.getVersion())) {
        this.status = { phase: 'current' }
        return
      }

      this.status = { phase: 'downloading', version, progress: 0 }
      await autoUpdater.downloadUpdate()
      this.status = { phase: 'restarting', version, progress: 100 }
      autoUpdater.quitAndInstall(false, true)
    } catch (error) {
      this.status = {
        phase: 'error',
        detail: error instanceof Error ? error.message : String(error),
      }
    }
  }

  protected isSupportedInstallation(): boolean {
    if (process.platform !== 'linux') {
      return true
    }
    if (process.env.APPIMAGE) {
      return true
    }
    const packageTypeFile = join(process.resourcesPath, 'package-type')
    return existsSync(packageTypeFile) && readFileSync(packageTypeFile, 'utf8').trim() === 'deb'
  }
}
