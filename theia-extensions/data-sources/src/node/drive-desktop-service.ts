// ******************************************************************************************
// Copyright (C) 2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { injectable } from '@theia/core/shared/inversify'
import { execFile } from 'child_process'
import { existsSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { promisify } from 'util'
import {
  DriveDesktopInstallStatus,
  DriveDesktopService,
} from '../common/drive-desktop-protocol'

const execFileAsync = promisify(execFile)

@injectable()
export class NodeDriveDesktopService implements DriveDesktopService {
  async detectInstallation(): Promise<DriveDesktopInstallStatus> {
    if (process.platform === 'darwin') {
      if (
        existsSync('/Applications/Google Drive.app') ||
        existsSync(join(homedir(), 'Applications', 'Google Drive.app'))
      ) {
        return 'installed'
      }
      try {
        const { stdout } = await execFileAsync(
          'mdfind', ['-name', 'Google Drive.app'], { timeout: 5000 },
        )
        return stdout.split(/\r?\n/).some((path) =>
          path.endsWith('/Google Drive.app') && existsSync(path),
        ) ? 'installed' : 'absent'
      } catch (error) {
        console.warn('Could not inspect macOS application registration:', error)
        return 'unknown'
      }
    }

    if (process.platform === 'win32') {
      const localAppData = process.env.LOCALAPPDATA
      const programFiles = process.env.ProgramFiles
      const programFilesX86 = process.env['ProgramFiles(x86)']
      const installDirs = [
        localAppData && join(localAppData, 'Google', 'DriveFS', 'GoogleDriveFS.exe'),
        programFiles && join(programFiles, 'Google', 'Drive File Stream', 'launch.bat'),
        programFilesX86 && join(programFilesX86, 'Google', 'Drive File Stream', 'launch.bat'),
      ]
      if (installDirs.some((path) => path && existsSync(path))) {
        return 'installed'
      }

      let registryAvailable = false
      for (const root of [
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
        'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
        'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
      ]) {
        try {
          const { stdout } = await execFileAsync(
            'reg', ['query', root, '/s', '/f', 'Google Drive', '/d'],
            { timeout: 8000, maxBuffer: 1024 * 1024 },
          )
          registryAvailable = true
          if (/Google Drive(?: for desktop| File Stream)?/i.test(stdout)) {
            return 'installed'
          }
        } catch (error) {
          if (this.isCommandNotFound(error)) {
            return 'unknown'
          }
          if (this.isRegistryNoMatch(error)) {
            registryAvailable = true
          }
        }
      }
      return registryAvailable ? 'absent' : 'unknown'
    }

    return 'unsupported'
  }

  protected isCommandNotFound(error: unknown): boolean {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
  }

  protected isRegistryNoMatch(error: unknown): boolean {
    return (error as { code?: number })?.code === 1
  }
}
