// ******************************************************************************************
// Copyright (C) 2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { mkdtempSync, mkdirSync, realpathSync, symlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { discoverMountedDriveFolders } from '../src/node/drive-desktop-service'

const fs = require('fs') as typeof import('fs')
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
    const runtimeDirectory = join(tmpdir(), 'rockit-gvfs-fixture')
    const gvfs = join(runtimeDirectory, 'gvfs')
    const mountName = 'google-drive:host=example.com,user=account'
    const mount = join(gvfs, mountName)
    const readdirSync = jest.spyOn(fs, 'readdirSync').mockImplementation((path) => {
      if (path === gvfs) return [{ name: mountName, isDirectory: () => true }] as never
      throw new Error('Directory does not exist')
    })
    const statSync = jest.spyOn(fs, 'statSync').mockImplementation((path) => {
      if (path === mount) return { isDirectory: () => true } as never
      throw new Error('Directory does not exist')
    })
    const realpathSync = jest.spyOn(fs, 'realpathSync').mockImplementation((path) => {
      if (path === mount) return mount as never
      throw new Error('Directory does not exist')
    })
    try {
      expect(discoverMountedDriveFolders('linux', '/home/example', {
        XDG_RUNTIME_DIR: runtimeDirectory,
      })).toContain(mount)
    } finally {
      readdirSync.mockRestore()
      statSync.mockRestore()
      realpathSync.mockRestore()
    }
  })
})
