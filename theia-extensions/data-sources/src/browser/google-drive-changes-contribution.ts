// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { AbstractViewContribution, codicon } from '@theia/core/lib/browser'
import { Command, nls } from '@theia/core/lib/common'
import { injectable } from '@theia/core/shared/inversify'
import { GoogleDriveChangesWidget } from './google-drive-changes-widget'
import { GoogleDriveChangesView } from './google-drive-changes-view'

export const OpenGoogleDriveChangesCommand: Command = {
  id: 'data-sources.google-drive.open-changes',
  label: nls.localize(
    'rockit/dataSources/googleDriveChangesOpen',
    'Open Google Drive Changes',
  ),
}

@injectable()
export class GoogleDriveChangesContribution
  extends AbstractViewContribution<GoogleDriveChangesWidget>
  implements GoogleDriveChangesView {
  constructor() {
    super({
      widgetId: GoogleDriveChangesWidget.ID,
      widgetName: GoogleDriveChangesWidget.LABEL,
      defaultWidgetOptions: { area: 'bottom' },
      toggleCommandId: OpenGoogleDriveChangesCommand.id,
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
