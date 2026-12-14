/** @jest-environment jsdom */

// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import frontendModule from '../src/browser/remote-storage-frontend-module'
import { REMOTE_STORAGE_EXTENSION_ID } from '../src/common'
import backendModule from '../src/node/remote-storage-backend-module'
import electronModule from '../src/electron-browser/legacy-drive-migration-module'

describe('remote-storage extension scaffold', () => {
  test('exports stable frontend and backend composition roots', () => {
    expect(frontendModule).toBeDefined()
    expect(backendModule).toBeDefined()
    expect(electronModule).toBeDefined()
    expect(REMOTE_STORAGE_EXTENSION_ID).toBe('remote-storage')
  })
})
