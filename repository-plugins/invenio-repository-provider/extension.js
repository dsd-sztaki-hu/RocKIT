// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const vscode = require('vscode')
const { InvenioClient } = require('./src/invenio-client')
const { InvenioValidateOperation } = require('./src/invenio-validate-operation')
const { InvenioDetectOperation } = require('./src/invenio-detect-operation')
const { InvenioCreateOperation } = require('./src/invenio-create-operation')
const { InvenioUpdateOperation } = require('./src/invenio-update-operation')
const { InvenioSyncOperation } = require('./src/invenio-sync-operation')
const { InvenioImportOperation } = require('./src/invenio-import-operation')
const { InvenioLinkOperation } = require('./src/invenio-link-operation')
const { InvenioDeleteOperation } = require('./src/invenio-delete-operation')
const { InvenioTargetOperation } = require('./src/invenio-target-operation')
const { invenioCreateOptions } = require('./src/invenio-create-options')
const { withRepositoryProgress } = require('./src/repository-progress')

const PROVIDER_ID = 'invenio'
const DETECT_COMMAND = 'rockit.invenio.detect'
const VALIDATE_COMMAND = 'rockit.invenio.validate'
const CREATE_COMMAND = 'rockit.invenio.create'
const UPDATE_COMMAND = 'rockit.invenio.update'
const SYNC_COMMAND = 'rockit.invenio.sync'
const IMPORT_COMMAND = 'rockit.invenio.import'
const LINK_COMMAND = 'rockit.invenio.link'
const DELETE_COMMAND = 'rockit.invenio.delete'
const LIST_TARGETS_COMMAND = 'rockit.invenio.listTargets'
const CREATE_OPTIONS_COMMAND = 'rockit.invenio.createOptions'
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
  const create = new InvenioCreateOperation({
    vscode,
    clientFactory: repository => new InvenioClient({
      baseUrl: repository.baseUrl,
      token: repository.apiKey,
    }),
  })
  const update = new InvenioUpdateOperation({
    vscode,
    clientFactory: repository => new InvenioClient({
      baseUrl: repository.baseUrl,
      token: repository.apiKey,
    }),
  })
  const sync = new InvenioSyncOperation({
    vscode,
    clientFactory: repository => new InvenioClient({
      baseUrl: repository.baseUrl,
      token: repository.apiKey,
    }),
  })
  const importRecord = new InvenioImportOperation({
    vscode,
    clientFactory: repository => new InvenioClient({
      baseUrl: repository.baseUrl,
      token: repository.apiKey,
    }),
  })
  const link = new InvenioLinkOperation({
    vscode,
    clientFactory: repository => new InvenioClient({
      baseUrl: repository.baseUrl,
      token: repository.apiKey,
    }),
  })
  const remove = new InvenioDeleteOperation({
    clientFactory: repository => new InvenioClient({
      baseUrl: repository.baseUrl,
      token: repository.apiKey,
    }),
  })
  const targets = new InvenioTargetOperation({ vscode })

  context.subscriptions.push(
    vscode.commands.registerCommand(DETECT_COMMAND, input => detect.execute(input)),
    vscode.commands.registerCommand(VALIDATE_COMMAND, input => validate.execute(input)),
    vscode.commands.registerCommand(CREATE_COMMAND, input =>
      withRepositoryProgress(vscode, PROVIDER_ID, input, {
        location: vscode.ProgressLocation.Notification,
        title: 'Exporting RO-Crate to InvenioRDM',
        cancellable: false,
      }, progress => create.execute(input, progress)),
    ),
    vscode.commands.registerCommand(UPDATE_COMMAND, input =>
      withRepositoryProgress(vscode, PROVIDER_ID, input, {
        location: vscode.ProgressLocation.Notification,
        title: 'Updating InvenioRDM draft',
        cancellable: false,
      }, progress => update.execute(input, progress)),
    ),
    vscode.commands.registerCommand(SYNC_COMMAND, input =>
      withRepositoryProgress(vscode, PROVIDER_ID, input, {
        location: vscode.ProgressLocation.Notification,
        title: 'Syncing InvenioRDM record',
        cancellable: false,
      }, progress => sync.execute(input, progress)),
    ),
    vscode.commands.registerCommand(IMPORT_COMMAND, input =>
      withRepositoryProgress(vscode, PROVIDER_ID, input, {
        location: vscode.ProgressLocation.Notification,
        title: 'Importing InvenioRDM record',
        cancellable: false,
      }, progress => importRecord.execute(input, progress)),
    ),
    vscode.commands.registerCommand(LINK_COMMAND, input =>
      withRepositoryProgress(vscode, PROVIDER_ID, input, {
        location: vscode.ProgressLocation.Notification,
        title: input?.mode === 'preview' ? 'Checking InvenioRDM record' : 'Linking InvenioRDM record',
        cancellable: false,
      }, progress => link.execute(input, progress)),
    ),
    vscode.commands.registerCommand(DELETE_COMMAND, input =>
      withRepositoryProgress(vscode, PROVIDER_ID, input, {
        location: vscode.ProgressLocation.Notification,
        title: 'Deleting InvenioRDM draft',
        cancellable: false,
      }, progress => remove.execute(input, progress)),
    ),
    vscode.commands.registerCommand(LIST_TARGETS_COMMAND, input => targets.list(input)),
    vscode.commands.registerCommand(CREATE_OPTIONS_COMMAND, input => invenioCreateOptions({
      repository: input.repository,
      clientFactory: repository => new InvenioClient({
        baseUrl: repository.baseUrl,
        token: repository.apiKey,
      }),
    })),
  )

  await vscode.commands.executeCommand('rockit.repositories.registerProvider', {
    id: PROVIDER_ID,
    displayName: 'InvenioRDM',
    extensionId: registeredExtensionId,
    protocolVersion: '1.0',
    detectionPriority: -10,
    operations: {
      detect: DETECT_COMMAND, validate: VALIDATE_COMMAND, create: CREATE_COMMAND,
      update: UPDATE_COMMAND, sync: SYNC_COMMAND, import: IMPORT_COMMAND, link: LINK_COMMAND,
      delete: DELETE_COMMAND, listTargets: LIST_TARGETS_COMMAND,
      createOptions: CREATE_OPTIONS_COMMAND,
    },
    importInput: {
      kind: 'url',
      title: { key: 'rockit/dataRepository/importInvenioRecord', defaultValue: 'Import InvenioRDM Record' },
      description: { key: 'rockit/dataRepository/importInvenioRecordDescription',
        defaultValue: 'Enter an InvenioRDM record or upload URL from this repository.' },
      placeholder: 'https://repo.example.org/records/abc12-def34',
      fieldLabel: { key: 'rockit/dataRepository/invenioRecordUrl', defaultValue: 'InvenioRDM Record URL' },
    },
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
