// ******************************************************************************************
// Copyright (C) 2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { injectable } from '@theia/core/shared/inversify'
import { execFile } from 'child_process'
import { existsSync, readdirSync, realpathSync, statSync } from 'fs'
import { homedir } from 'os'
import { join, win32 } from 'path'
import { promisify } from 'util'
import {
  DriveDesktopInstallStatus,
  DriveDesktopService,
} from '../common/drive-desktop-protocol'

const execFileAsync = promisify(execFile)

@injectable()
export class NodeDriveDesktopService implements DriveDesktopService {
  async findMountedFolders(): Promise<string[]> {
    return discoverMountedDriveFolders(process.platform, homedir(), process.env)
  }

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

/** Local mounts only: no Drive credentials or Drive API access is used here. */
export function discoverMountedDriveFolders(
  platform: NodeJS.Platform,
  home: string,
  environment: NodeJS.ProcessEnv,
): string[] {
  const candidates: string[] = []
  const configured = environment.ROCKIT_GOOGLE_DRIVE_MOUNT_PATH?.trim()
  if (configured) candidates.push(configured.replace(/^~(?=[/\\]|$)/, home))

  if (platform === 'darwin') {
    const cloudStorage = join(home, 'Library', 'CloudStorage')
    for (const name of directoryNames(cloudStorage).filter((name) => name.startsWith('GoogleDrive-'))) {
      const root = join(cloudStorage, name)
      const driveFolders = ['My Drive', 'Shared drives']
        .map((folder) => join(root, folder))
        .filter(isDirectory)
      candidates.push(...(driveFolders.length ? driveFolders : [root]))
    }
    for (const root of ['/Volumes/GoogleDrive', '/Volumes/Google Drive', join(home, 'Google Drive')]) {
      const myDrive = join(root, 'My Drive')
      candidates.push(isDirectory(myDrive) ? myDrive : root)
    }
  } else if (platform === 'win32') {
    // Drive for desktop's streamed drive can use a letter other than G:.
    for (const letter of 'DEFGHIJKLMNOPQRSTUVWXYZ') {
      const root = `${letter}:\\`
      candidates.push(win32.join(root, 'My Drive'), win32.join(root, 'Shared drives'))
    }
    candidates.push(win32.join(home, 'My Drive')) // Common mirror-mode location.
  } else if (platform === 'linux') {
    const runtimeDirectory = environment.XDG_RUNTIME_DIR ||
      join('/run/user', String(process.getuid?.() ?? ''))
    const gvfs = join(runtimeDirectory, 'gvfs')
    candidates.push(...directoryNames(gvfs)
      .filter((name) => name.startsWith('google-drive:'))
      .map((name) => join(gvfs, name)))
    for (const root of [join(home, 'Google Drive'), join(home, 'gdrive'), '/mnt', join('/media', environment.USER ?? ''), join('/run/media', environment.USER ?? '')]) {
      if (root === '/mnt' || root.startsWith('/media/') || root.startsWith('/run/media/')) {
        candidates.push(...directoryNames(root)
          .filter((name) => /^(?:google[ -]?drive|gdrive)$/i.test(name))
          .map((name) => join(root, name)))
      } else {
        candidates.push(root)
      }
    }
  }

  return [...new Set(candidates.filter(isDirectory).map((candidate) => {
    try {
      return realpathSync(candidate)
    } catch {
      return candidate
    }
  }))]
}

function directoryNames(directory: string): string[] {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return []
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}
