// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

// '@lumino/dragdrop' reads DragEvent while the Theia browser modules load.
global.DragEvent = class DragEvent {}

const { TextDecoder, TextEncoder } = require('node:util')
global.TextEncoder ??= TextEncoder
global.TextDecoder ??= TextDecoder

if (typeof document !== 'undefined') {
  document.queryCommandSupported = () => false
  document.queryCommandEnabled = () => false
  document.execCommand = () => false

  const {
    FrontendApplicationConfigProvider,
  } = require('@theia/core/lib/browser/frontend-application-config-provider')
  try {
    FrontendApplicationConfigProvider.get()
  } catch {
    FrontendApplicationConfigProvider.set({})
  }
}
