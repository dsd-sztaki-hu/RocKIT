// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const vscode = require('vscode')
const {
  activateGoogleDriveStorageProvider,
  deactivateGoogleDriveStorageProvider,
} = require('./src/google-drive-storage-provider')

/** @param {import('vscode').ExtensionContext} context */
async function activate(context) {
  return activateGoogleDriveStorageProvider(vscode, context)
}

async function deactivate() {
  await deactivateGoogleDriveStorageProvider(vscode)
}

module.exports = { activate, deactivate }
