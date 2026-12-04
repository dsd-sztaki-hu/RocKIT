// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const vscode = require('vscode')
const {
  activateRohubProvider,
  deactivateRohubProvider,
} = require('./src/rohub-provider')

/** @param {import('vscode').ExtensionContext} context */
async function activate(context) {
  await activateRohubProvider(vscode, context)
}

async function deactivate() {
  await deactivateRohubProvider(vscode)
}

module.exports = { activate, deactivate }
