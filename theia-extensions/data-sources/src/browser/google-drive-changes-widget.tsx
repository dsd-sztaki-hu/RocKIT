// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget'
import { nls } from '@theia/core/lib/common'
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify'
import * as React from '@theia/core/shared/react'
import { GoogleDriveChangeEntry } from '../common/google-drive-json-merge'
import {
  GoogleDriveChangesReviewService,
  GoogleDriveChangesReviewState,
} from './google-drive-changes-review-service'

type ChangeFilter = 'remote' | 'local' | 'all'

@injectable()
export class GoogleDriveChangesWidget extends ReactWidget {
  static readonly ID = 'data-sources:google-drive-changes'
  static readonly LABEL = nls.localize(
    'rockit/dataSources/googleDriveChangesTitle',
    'Google Drive Changes',
  )

  @inject(GoogleDriveChangesReviewService)
  protected readonly reviewService: GoogleDriveChangesReviewService

  protected review: GoogleDriveChangesReviewState | undefined
  protected filter: ChangeFilter = 'remote'

  @postConstruct()
  protected init(): void {
    this.id = GoogleDriveChangesWidget.ID
    this.title.label = GoogleDriveChangesWidget.LABEL
    this.title.caption = GoogleDriveChangesWidget.LABEL
    this.title.iconClass = 'codicon codicon-git-compare'
    this.title.closable = true
    this.addClass('google-drive-changes-widget')
    this.review = this.reviewService.current
    this.toDispose.push(this.reviewService.onDidChange((review) => {
      const previousRevision = this.review?.preview.revision
      this.review = review
      if (review?.preview.revision !== previousRevision) {
        this.filter = 'remote'
      }
      this.update()
    }))
    // The review request normally exists before this lazily-created view is
    // attached, so no change event is emitted after subscribing. Render the
    // captured initial state explicitly.
    this.update()
  }

  protected render(): React.ReactNode {
    const review = this.review
    if (!review) {
      return <div className='google-drive-changes-empty'>
        {nls.localize(
          'rockit/dataSources/googleDriveChangesEmpty',
          'No Google Drive changes are waiting for review.',
        )}
      </div>
    }
    const entries = this.filteredEntries(review.preview.changes)
    const remoteCount = review.preview.changes.filter(
      (entry) => entry.source === 'remote' || entry.source === 'both' || entry.source === 'conflict',
    ).length
    const localCount = review.preview.changes.filter(
      (entry) => entry.source === 'local' || entry.source === 'both' || entry.source === 'conflict',
    ).length
    const busy = review.phase === 'applying' || review.phase === 'reloading'
    const conflictPaths = review.preview.status === 'conflict'
      ? review.preview.conflict.conflictingPaths ?? []
      : []
    const unresolvedConflicts = conflictPaths.filter(
      (path) => !review.resolutions[path],
    ).length

    return <div className='google-drive-changes-content'>
      <div className='google-drive-changes-header'>
        <div>
          <strong>{nls.localize(
            'rockit/dataSources/googleDriveChangesRevision',
            'Drive revision: {0}',
            review.preview.revision,
          )}</strong>
          {review.modifiedTime && <span className='google-drive-changes-time'>
            {new Date(review.modifiedTime).toLocaleString()}
          </span>}
        </div>
        <div className='google-drive-changes-summary'>
          <span className='google-drive-change-badge remote'>{nls.localize(
            'rockit/dataSources/googleDriveChangesDriveCount',
            '{0} Drive',
            remoteCount,
          )}</span>
          <span className='google-drive-change-badge local'>{nls.localize(
            'rockit/dataSources/googleDriveChangesLocalCount',
            '{0} local',
            localCount,
          )}</span>
        </div>
      </div>

      <div className='google-drive-changes-filters' role='tablist'>
        {this.filterButton('remote', nls.localize(
          'rockit/dataSources/googleDriveChangesRemote',
          'Remote changes',
        ))}
        {this.filterButton('local', nls.localize(
          'rockit/dataSources/googleDriveChangesLocal',
          'Local context',
        ))}
        {this.filterButton('all', nls.localize(
          'rockit/dataSources/googleDriveChangesAll',
          'All changes',
        ))}
      </div>

      <div className='google-drive-changes-list'>
        {entries.length > 0
          ? entries.map((entry) => this.renderEntry(entry))
          : <div className='google-drive-changes-empty-filter'>
              {nls.localize(
                'rockit/dataSources/googleDriveChangesNoFilterResults',
                'No changes in this category.',
              )}
            </div>}
      </div>

      {review.error && <div className='google-drive-changes-error' role='alert'>
        <span className='codicon codicon-error' /> {review.error}
      </div>}
      {review.phase === 'applied' && <div className='google-drive-changes-applied'>
        <span className='codicon codicon-check' />{' '}
        {nls.localize(
          'rockit/dataSources/googleDriveChangesApplied',
          'Combined changes are displayed in the editor. Save to upload them to Google Drive.',
        )}
      </div>}

      <div className='google-drive-changes-actions'>
        <button
          className='theia-button secondary'
          disabled={busy}
          onClick={() => void this.reviewService.hide()}
        >
          {nls.localize('rockit/dataSources/googleDriveChangesLater', 'Later')}
        </button>
        <button
          className='theia-button secondary'
          disabled={busy}
          onClick={() => void this.reviewService.reload()}
        >
          {nls.localize(
            'rockit/dataSources/googleDriveRemoteChangeReloadDiscard',
            'Discard & reload',
          )}
        </button>
        <button
          className='theia-button main'
          disabled={review.phase !== 'ready' || unresolvedConflicts > 0}
          onClick={() => void this.reviewService.apply()}
        >
          {review.phase === 'applying'
            ? nls.localize('rockit/dataSources/googleDriveChangesApplying', 'Applying…')
            : unresolvedConflicts > 0
              ? nls.localize(
                  'rockit/dataSources/googleDriveChangesUnresolved',
                  'Resolve {0} conflict(s)',
                  unresolvedConflicts,
                )
            : nls.localize(
                'rockit/dataSources/googleDriveChangesApply',
                'Apply combined preview',
              )}
        </button>
      </div>
    </div>
  }

  protected filterButton(filter: ChangeFilter, label: string): React.ReactNode {
    return <button
      className={`google-drive-changes-filter ${this.filter === filter ? 'selected' : ''}`}
      role='tab'
      aria-selected={this.filter === filter}
      onClick={() => {
        this.filter = filter
        this.update()
      }}
    >{label}</button>
  }

  protected filteredEntries(entries: GoogleDriveChangeEntry[]): GoogleDriveChangeEntry[] {
    if (this.filter === 'all') {
      return entries
    }
    return entries.filter((entry) => this.filter === 'remote'
      ? entry.source === 'remote' || entry.source === 'both' || entry.source === 'conflict'
      : entry.source === 'local' || entry.source === 'both' || entry.source === 'conflict')
  }

  protected renderEntry(entry: GoogleDriveChangeEntry): React.ReactNode {
    const title = entry.entityLabel || entry.entityId || nls.localize(
      'rockit/dataSources/googleDriveChangesMetadata',
      'RO-Crate metadata',
    )
    const property = entry.property
      ? this.humanizeProperty(entry.property)
      : entry.kind === 'added'
        ? nls.localize('rockit/dataSources/googleDriveChangesEntityAdded', 'Entity added')
        : entry.kind === 'removed'
          ? nls.localize('rockit/dataSources/googleDriveChangesEntityRemoved', 'Entity removed')
          : nls.localize('rockit/dataSources/googleDriveChangesEntityChanged', 'Entity changed')
    return <section className='google-drive-change-entry' key={`${entry.path}:${entry.source}`}>
      <div className='google-drive-change-entry-heading'>
        <div>
          <strong>{title}</strong>
          {entry.entityId && entry.entityLabel !== entry.entityId &&
            <span className='google-drive-change-entity-id'>{entry.entityId}</span>}
        </div>
        <span className={`google-drive-change-badge ${entry.source}`}>{this.sourceLabel(entry.source)}</span>
      </div>
      <div className='google-drive-change-property'>{property}</div>
      <div className='google-drive-change-values'>
        {this.renderValue(nls.localize(
          'rockit/dataSources/googleDriveChangesBefore',
          'Before',
        ), entry.baseValue, entry.kind === 'added')}
        {(entry.source === 'remote' || entry.source === 'both' || entry.source === 'conflict') &&
          this.renderValue(nls.localize(
            'rockit/dataSources/googleDriveChangesDriveValue',
            'Drive',
          ), entry.remoteValue, entry.kind === 'removed')}
        {(entry.source === 'local' || entry.source === 'both' || entry.source === 'conflict') &&
          this.renderValue(nls.localize(
            'rockit/dataSources/googleDriveChangesLocalValue',
            'Local',
          ), entry.localValue, entry.kind === 'removed')}
        {entry.source !== 'conflict' && this.renderValue(nls.localize(
          'rockit/dataSources/googleDriveChangesResult',
          'Result',
        ), entry.resultValue, false)}
      </div>
      {this.isResolvableConflict(entry) && this.renderConflictChoices(entry)}
    </section>
  }

  protected renderConflictChoices(entry: GoogleDriveChangeEntry): React.ReactNode {
    const selected = this.review?.resolutions[entry.path]
    return <div className='google-drive-conflict-choices'>
      <span>{nls.localize(
        'rockit/dataSources/googleDriveChangesChooseValue',
        'Choose the value to keep:',
      )}</span>
      <button
        className={`theia-button secondary ${selected === 'local' ? 'selected' : ''}`}
        aria-pressed={selected === 'local'}
        onClick={() => this.reviewService.choose(entry.path, 'local')}
      >
        {nls.localize(
          'rockit/dataSources/googleDriveChangesKeepLocal',
          'Keep local',
        )}
      </button>
      <button
        className={`theia-button secondary ${selected === 'remote' ? 'selected' : ''}`}
        aria-pressed={selected === 'remote'}
        onClick={() => this.reviewService.choose(entry.path, 'remote')}
      >
        {nls.localize(
          'rockit/dataSources/googleDriveChangesUseDrive',
          'Use Drive',
        )}
      </button>
    </div>
  }

  protected isResolvableConflict(entry: GoogleDriveChangeEntry): boolean {
    return this.review?.preview.status === 'conflict' && Boolean(
      this.review.preview.conflict.conflictingPaths?.includes(entry.path),
    )
  }

  protected renderValue(label: string, value: unknown, missing: boolean): React.ReactNode {
    const rendered = missing
      ? nls.localize('rockit/dataSources/googleDriveChangesNotPresent', 'Not present')
      : this.formatValue(value)
    return <div className='google-drive-change-value'>
      <span>{label}</span>
      <pre>{rendered}</pre>
    </div>
  }

  protected formatValue(value: unknown): string {
    if (value === undefined) {
      return nls.localize('rockit/dataSources/googleDriveChangesRemoved', 'Removed')
    }
    if (typeof value === 'string') {
      return value
    }
    return JSON.stringify(value, undefined, 2)
  }

  protected humanizeProperty(property: string): string {
    return property
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/^./, (character) => character.toUpperCase())
  }

  protected sourceLabel(source: GoogleDriveChangeEntry['source']): string {
    switch (source) {
      case 'remote': return nls.localize(
        'rockit/dataSources/googleDriveChangesSourceDrive',
        'DRIVE',
      )
      case 'local': return nls.localize(
        'rockit/dataSources/googleDriveChangesSourceLocal',
        'LOCAL',
      )
      case 'both': return nls.localize(
        'rockit/dataSources/googleDriveChangesSourceBoth',
        'BOTH',
      )
      case 'conflict': return nls.localize(
        'rockit/dataSources/googleDriveChangesSourceConflict',
        'CONFLICT',
      )
    }
  }
}
