// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { AbstractViewContribution, codicon } from '@theia/core/lib/browser'
import { Command, nls } from '@theia/core/lib/common'
import { injectable } from '@theia/core/shared/inversify'
import { RemoteChangesView } from './remote-changes-view'
import { RemoteChangesWidget } from './remote-changes-widget'

export const OpenRemoteChangesCommand: Command = {
  // Preserve the command ID while Phase A keeps existing layouts and keybindings compatible.
  id: 'data-sources.google-drive.open-changes',
  label: nls.localize('rockit/remoteStorage/changesOpen', 'Open Remote Changes'),
}

@injectable()
export class RemoteChangesContribution
  extends AbstractViewContribution<RemoteChangesWidget>
  implements RemoteChangesView
{
  constructor() {
    super({
      widgetId: RemoteChangesWidget.ID,
      widgetName: RemoteChangesWidget.LABEL,
      defaultWidgetOptions: { area: 'bottom' },
      toggleCommandId: OpenRemoteChangesCommand.id,
    })
  }

  readonly iconClass = codicon('git-compare')

  async open(): Promise<void> {
    await this.openView({ activate: true, reveal: true })
  }

  async close(): Promise<void> {
    await this.closeView()
  }
}
