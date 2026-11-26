// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { RohubAuthenticationService } = require('./rohub-authentication')
const { RohubClient } = require('./rohub-client')
const { RohubLinkOperation } = require('./rohub-link-operation')
const { RohubCreateOperation } = require('./rohub-create-operation')
const { RohubUpdateOperation } = require('./rohub-update-operation')
const { RohubSyncOperation } = require('./rohub-sync-operation')
const { RohubDeleteOperation } = require('./rohub-delete-operation')
const { withRepositoryProgress } = require('./repository-progress')

const PROVIDER_ID = 'rohub'
const REGISTER_COMMAND = 'rockit.repositories.registerProvider'
const UNREGISTER_COMMAND = 'rockit.repositories.unregisterProvider'
const AUTHENTICATE_COMMAND = 'rockit.rohub.authenticate'
const AUTHENTICATION_STATUS_COMMAND = 'rockit.rohub.authenticationStatus'
const DISCONNECT_COMMAND = 'rockit.rohub.disconnect'
const CREATE_COMMAND = 'rockit.rohub.create'
const CREATE_OPTIONS_COMMAND = 'rockit.rohub.createOptions'
const UPDATE_COMMAND = 'rockit.rohub.update'
const SYNC_COMMAND = 'rockit.rohub.sync'
const DELETE_COMMAND = 'rockit.rohub.delete'
const LINK_COMMAND = 'rockit.rohub.link'
const LIST_TARGETS_COMMAND = 'rockit.rohub.listTargets'
const VALIDATE_COMMAND = 'rockit.rohub.validate'

let registeredExtensionId

async function activateRohubProvider(vscode, context, overrides = {}) {
  registeredExtensionId = context.extension.id
  const authentication = overrides.authenticationService ||
    new RohubAuthenticationService({ vscode, context })
  const clientFactory = overrides.clientFactory ||
    ((repository) => new RohubClient({ baseUrl: repository.baseUrl }))
  const linkOperation = new RohubLinkOperation({
    vscode,
    clientFactory,
    authentication,
  })

  const createOperation = new RohubCreateOperation({ vscode, clientFactory, authentication })
  const updateOperation = new RohubUpdateOperation({ vscode, clientFactory, authentication })
  const syncOperation = new RohubSyncOperation({ vscode, clientFactory, authentication })
  const deleteOperation = new RohubDeleteOperation({ vscode, clientFactory, authentication })

  context.subscriptions.push(
    vscode.commands.registerCommand(DELETE_COMMAND, input =>
      withRepositoryProgress(vscode, PROVIDER_ID, input, {
        location: vscode.ProgressLocation?.Notification,
        title: 'Deleting ROHub Research Object', cancellable: false,
      }, progress => deleteOperation.execute(input, progress)),
    ),
    vscode.commands.registerCommand(UPDATE_COMMAND, input =>
      withRepositoryProgress(vscode, PROVIDER_ID, input, {
        location: vscode.ProgressLocation?.Notification,
        title: 'Updating ROHub Research Object', cancellable: false,
      }, progress => updateOperation.execute(input, progress)),
    ),
    vscode.commands.registerCommand(SYNC_COMMAND, input =>
      withRepositoryProgress(vscode, PROVIDER_ID, input, {
        location: vscode.ProgressLocation?.Notification,
        title: 'Synchronizing from ROHub', cancellable: false,
      }, progress => syncOperation.execute(input, progress)),
    ),
    vscode.commands.registerCommand(CREATE_COMMAND, input =>
      withRepositoryProgress(vscode, PROVIDER_ID, input, {
        location: vscode.ProgressLocation?.Notification,
        title: 'Exporting RO-Crate to ROHub',
        cancellable: false,
      }, progress => createOperation.execute(input, progress)),
    ),
    vscode.commands.registerCommand(CREATE_OPTIONS_COMMAND, async input => {
      const repository = input?.repository
      if (!repository) throw new Error('ROHub create options require a repository.')
      const token = await authentication.accessToken(input)
      const areas = await clientFactory(repository).listResearchAreas(token)
      const names = [...new Set(areas.map(area => area?.name).filter(Boolean))].sort()
      if (!names.length) throw new Error('ROHub returned no research areas.')
      return { fields: [
        {
          id: 'accessMode',
          label: { key: 'rockit/dataRepository/visibility', defaultValue: 'Visibility' },
          type: 'select', required: true, defaultValue: 'PUBLIC',
          description: {
            key: 'rockit/dataRepository/rohubVisibilityHelp',
            defaultValue: 'Choose the ROHub access mode for the new Research Object.',
          },
          options: ['PUBLIC', 'PRIVATE', 'OPEN'].map(value => ({
            value,
            label: {
              key: `rockit/dataRepository/visibility${value.charAt(0) + value.slice(1).toLowerCase()}`,
              defaultValue: value.charAt(0) + value.slice(1).toLowerCase(),
            },
          })),
        },
        {
          id: 'researchAreas',
          label: { key: 'rockit/dataRepository/researchAreas', defaultValue: 'Research areas' },
          type: 'multiselect', required: true,
          searchable: true, options: names.map(name => ({ value: name, label: name })),
        },
      ] }
    }),
    vscode.commands.registerCommand(AUTHENTICATE_COMMAND, input =>
      authentication.authenticate(input),
    ),
    vscode.commands.registerCommand(AUTHENTICATION_STATUS_COMMAND, input =>
      authentication.status(input),
    ),
    vscode.commands.registerCommand(DISCONNECT_COMMAND, input =>
      authentication.disconnect(input),
    ),
    vscode.commands.registerCommand(LINK_COMMAND, input =>
      linkOperation.execute(input),
    ),
    vscode.commands.registerCommand(LIST_TARGETS_COMMAND, input =>
      linkOperation.listTargets(input),
    ),
    vscode.commands.registerCommand(VALIDATE_COMMAND, async input => {
      const repository = input?.repository
      if (!repository) throw new Error('ROHub connection validation requires a repository.')
      const accessToken = await authentication.accessToken(input)
      const profile = await clientFactory(repository).whoAmI(accessToken)
      const status = await authentication.status(input)
      return {
        valid: true,
        userName: profile?.username || profile?.email || profile?.display_name,
        accountLabel: status.accountLabel,
        expirationDate: status.expirationDate,
      }
    }),
  )

  await vscode.commands.executeCommand(REGISTER_COMMAND, {
    id: PROVIDER_ID,
    displayName: 'ROHub',
    extensionId: registeredExtensionId,
    protocolVersion: '1.0',
    operations: {
      authenticate: AUTHENTICATE_COMMAND,
      authenticationStatus: AUTHENTICATION_STATUS_COMMAND,
      disconnect: DISCONNECT_COMMAND,
      createOptions: CREATE_OPTIONS_COMMAND,
      create: CREATE_COMMAND,
      update: UPDATE_COMMAND,
      sync: SYNC_COMMAND,
      delete: DELETE_COMMAND,
      link: LINK_COMMAND,
      listTargets: LIST_TARGETS_COMMAND,
      validate: VALIDATE_COMMAND,
    },
    connection: {
      authentication: 'provider',
      authenticationLabel: { key: 'rockit/dataRepository/rohubAccount', defaultValue: 'ROHub account' },
      authenticationDescription: {
        key: 'rockit/dataRepository/rohubAuthenticationDescription',
        defaultValue: 'Sign in with your ROHub email or username. RocKIT stores the resulting Keycloak tokens securely.',
      },
    },
  })
}

async function deactivateRohubProvider(vscode) {
  if (!registeredExtensionId) return
  await vscode.commands.executeCommand(UNREGISTER_COMMAND, PROVIDER_ID, registeredExtensionId)
  registeredExtensionId = undefined
}

module.exports = {
  CREATE_COMMAND,
  CREATE_OPTIONS_COMMAND,
  UPDATE_COMMAND,
  SYNC_COMMAND,
  DELETE_COMMAND,
  AUTHENTICATE_COMMAND,
  AUTHENTICATION_STATUS_COMMAND,
  DISCONNECT_COMMAND,
  LINK_COMMAND,
  LIST_TARGETS_COMMAND,
  PROVIDER_ID,
  VALIDATE_COMMAND,
  activateRohubProvider,
  deactivateRohubProvider,
}
