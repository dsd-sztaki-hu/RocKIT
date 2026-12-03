// ******************************************************************************************
// Copyright (C) 2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { mkdtempSync, mkdirSync, realpathSync, symlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { discoverMountedDriveFolders } from '../src/node/drive-desktop-service'

const rmSync = (require('fs') as {
  rmSync(path: string, options: { recursive: boolean; force: boolean }): void
}).rmSync

describe('mounted Google Drive folder discovery', () => {
  test('finds macOS CloudStorage mounts and starts in My Drive', () => {
    const home = mkdtempSync(join(tmpdir(), 'rockit-drive-mount-'))
    const myDrive = join(home, 'Library', 'CloudStorage', 'GoogleDrive-account', 'My Drive')
    try {
      mkdirSync(myDrive, { recursive: true })
      symlinkSync(join(home, 'Library', 'CloudStorage', 'GoogleDrive-account'), join(home, 'Google Drive'))
      const folders = discoverMountedDriveFolders('darwin', home, {})
      expect(folders.filter((path) => path === realpathSync(myDrive))).toHaveLength(1)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('accepts a configured mounted folder on macOS, Windows, and Linux', () => {
    const home = mkdtempSync(join(tmpdir(), 'rockit-drive-mount-'))
    try {
      for (const platform of ['darwin', 'win32', 'linux'] as const) {
        expect(discoverMountedDriveFolders(platform, home, {
          ROCKIT_GOOGLE_DRIVE_MOUNT_PATH: home,
        })).toContain(realpathSync(home))
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('finds a Linux GVfs Google Drive mount', () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), 'rockit-gvfs-'))
    const mount = join(runtimeDirectory, 'gvfs', 'google-drive:host=example.com,user=account')
    try {
      mkdirSync(mount, { recursive: true })
      expect(discoverMountedDriveFolders('linux', '/home/example', {
        XDG_RUNTIME_DIR: runtimeDirectory,
      })).toContain(realpathSync(mount))
    } finally {
      rmSync(runtimeDirectory, { recursive: true, force: true })
    }
  })
})
