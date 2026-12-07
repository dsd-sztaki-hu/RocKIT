// Copyright (C) 2026 SZTAKI. SPDX-License-Identifier: Apache-2.0

import { ReactDialog } from '@theia/core/lib/browser/dialogs/react-dialog'
import { nls } from '@theia/core/lib/common/nls'
import * as React from '@theia/core/shared/react'
import type { DuplicateEntityId } from '../../common/duplicate-ro-crate-ids'
import './ro-crate-duplicate-ids.css'

export class RoCrateDuplicateIdsDialog extends ReactDialog<boolean> {
  protected checking = false

  constructor(
    protected duplicates: DuplicateEntityId[],
    protected readonly checkAgain: () => Promise<void>,
  ) {
    super({
      title: nls.localize(
        'rockit/appState/duplicateIds/title',
        'Duplicate entity IDs found',
      ),
      maxWidth: 660,
    })
    this.appendCloseButton(
      nls.localize('rockit/appState/recovery/close', 'Close RO-Crate'),
    )
    this.appendAcceptButton(
      nls.localize('rockit/appState/duplicateIds/checkAgain', 'Check again'),
    )
  }

  get value(): boolean {
    return true
  }

  setDuplicates(duplicates: DuplicateEntityId[]): void {
    this.duplicates = duplicates
    this.update()
  }

  showReadError(message: string): void {
    this.setErrorMessage(message)
  }

  protected async accept(): Promise<void> {
    if (this.checking) return
    this.checking = true
    this.setErrorMessage('')
    if (this.acceptButton) this.acceptButton.disabled = true
    try {
      await this.checkAgain()
    } finally {
      this.checking = false
      if (!this.isDisposed && this.acceptButton) this.acceptButton.disabled = false
    }
  }

  protected render(): React.ReactNode {
    return (
      <div className="duplicate-ids-dialog">
        <div className="duplicate-ids-dialog__notice">
          <i className="fa fa-exclamation-triangle" aria-hidden="true" />
          <div>
            <strong>
              {nls.localize(
                'rockit/appState/duplicateIds/paused',
                'Metadata editing is paused',
              )}
            </strong>
            <p>
              {nls.localize(
                'rockit/appState/duplicateIds/explanation',
                'The entries listed below share the same @id. The metadata interface cannot work reliably until these conflicts are fixed, so metadata editing is paused.',
              )}
            </p>
          </div>
        </div>
        <div className="duplicate-ids-dialog__groups">
          {this.duplicates.map((group) => (
            <section key={group.id}>
              <h3>
                <code>{group.id}</code>
              </h3>
              <table>
                <thead>
                  <tr>
                    <th>{nls.localize('rockit/appState/duplicateIds/entry', 'Entry')}</th>
                    <th>{nls.localize('rockit/appState/duplicateIds/name', 'Name')}</th>
                    <th>{nls.localize('rockit/appState/duplicateIds/type', 'Type')}</th>
                  </tr>
                </thead>
                <tbody>
                  {group.entries.map((entry) => (
                    <tr key={entry.graphIndex}>
                      <td>{entry.graphIndex + 1}</td>
                      <td>
                        {entry.name ||
                          nls.localize(
                            'rockit/appState/duplicateIds/unnamed',
                            '(unnamed)',
                          )}
                      </td>
                      <td>{entry.type || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          ))}
        </div>
        <p className="duplicate-ids-dialog__help">
          {nls.localize(
            'rockit/appState/duplicateIds/help',
            'Correct the duplicate IDs and their references in ro-crate-metadata.json outside RocKIT, then save the file and select Check again. You can also close the RO-Crate and reopen it after fixing the file. RocKIT will not change the file for you.',
          )}
        </p>
      </div>
    )
  }
}
