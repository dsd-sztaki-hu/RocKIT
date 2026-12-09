// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const vscode = require('vscode')
const { InvenioClient } = require('./src/invenio-client')
const { InvenioValidateOperation } = require('./src/invenio-validate-operation')
const { InvenioDetectOperation } = require('./src/invenio-detect-operation')

const PROVIDER_ID = 'invenio'
const DETECT_COMMAND = 'rockit.invenio.detect'
const VALIDATE_COMMAND = 'rockit.invenio.validate'
let registeredExtensionId

async function activate(context) {
  registeredExtensionId = context.extension.id
  const detect = new InvenioDetectOperation()
  const validate = new InvenioValidateOperation({
    clientFactory: repository => new InvenioClient({
      baseUrl: repository.baseUrl,
      token: repository.apiKey,
    }),
  })

  context.subscriptions.push(
    vscode.commands.registerCommand(DETECT_COMMAND, input => detect.execute(input)),
    vscode.commands.registerCommand(VALIDATE_COMMAND, input => validate.execute(input)),
  )

  await vscode.commands.executeCommand('rockit.repositories.registerProvider', {
    id: PROVIDER_ID,
    displayName: 'InvenioRDM',
    extensionId: registeredExtensionId,
    protocolVersion: '1.0',
    detectionPriority: -10,
    operations: { detect: DETECT_COMMAND, validate: VALIDATE_COMMAND },
    connection: { authentication: 'apiKey', requiresApiKey: true },
  })
}

async function deactivate() {
  if (registeredExtensionId) {
    await vscode.commands.executeCommand(
      'rockit.repositories.unregisterProvider', PROVIDER_ID, registeredExtensionId,
    )
  }
}

module.exports = { activate, deactivate }
