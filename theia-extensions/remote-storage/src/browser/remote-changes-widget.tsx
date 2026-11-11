// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget'
import { nls } from '@theia/core/lib/common'
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify'
import * as React from '@theia/core/shared/react'
import { RemoteChangeEntry } from '../common/remote-ro-crate-merge'
import {
  RemoteChangesReviewService,
  RemoteChangesReviewState,
} from './remote-changes-review-service'

type ChangeFilter = 'remote' | 'local' | 'all'

@injectable()
export class RemoteChangesWidget extends ReactWidget {
  // Preserve the widget ID so existing saved layouts restore the renamed view.
  static readonly ID = 'data-sources:google-drive-changes'
  static readonly LABEL = nls.localize(
    'rockit/remoteStorage/changesTitle',
    'Remote Changes',
  )

  @inject(RemoteChangesReviewService)
  protected readonly reviewService: RemoteChangesReviewService

  protected review: RemoteChangesReviewState | undefined
  protected filter: ChangeFilter = 'remote'
  protected readonly customEditors = new Set<string>()
  protected readonly customDrafts = new Map<string, string>()
  protected readonly customErrors = new Map<string, string>()

  @postConstruct()
  protected init(): void {
    this.id = RemoteChangesWidget.ID
    this.title.iconClass = 'codicon codicon-git-compare'
    this.title.closable = true
    this.addClass('google-drive-changes-widget')
    this.review = this.reviewService.current
    this.updateTitle(this.review)
    this.toDispose.push(
      this.reviewService.onDidChange((review) => {
        const previousRevision = this.review?.preview.revision
        this.review = review
        if (review?.preview.revision !== previousRevision) {
          this.filter = 'remote'
          this.customEditors.clear()
          this.customDrafts.clear()
          this.customErrors.clear()
        }
        this.updateTitle(review)
        this.update()
      }),
    )
    // The review request normally exists before this lazily-created view is
    // attached, so no change event is emitted after subscribing. Render the
    // captured initial state explicitly.
    this.update()
  }

  protected render(): React.ReactNode {
    const review = this.review
    if (!review) {
      return (
        <div className="google-drive-changes-empty">
          {nls.localize(
            'rockit/remoteStorage/changesEmpty',
            'No remote changes are waiting for review.',
          )}
        </div>
      )
    }
    const entries = this.filteredEntries(review.preview.changes)
    const remoteCount = review.preview.changes.filter(
      (entry) =>
        entry.source === 'remote' ||
        entry.source === 'both' ||
        entry.source === 'conflict',
    ).length
    const localCount = review.preview.changes.filter(
      (entry) =>
        entry.source === 'local' ||
        entry.source === 'both' ||
        entry.source === 'conflict',
    ).length
    const busy = review.phase === 'applying' || review.phase === 'reloading'
    const conflictPaths =
      review.preview.status === 'conflict'
        ? (review.preview.conflict.conflictingPaths ?? [])
        : []
    const unresolvedConflicts = conflictPaths.filter(
      (path) => !review.resolutions[path],
    ).length

    return (
      <div className="google-drive-changes-content">
        <div className="google-drive-changes-header">
          <div>
            <strong>
              {nls.localize(
                'rockit/remoteStorage/changesRevision',
                '{0} revision: {1}',
                review.providerLabel,
                review.preview.revision,
              )}
            </strong>
            {review.modifiedTime && (
              <span className="google-drive-changes-time">
                {new Date(review.modifiedTime).toLocaleString()}
              </span>
            )}
          </div>
          <div className="google-drive-changes-summary">
            <span className="google-drive-change-badge remote">
              {nls.localize(
                'rockit/remoteStorage/changesRemoteCount',
                '{0} {1}',
                remoteCount,
                review.providerLabel,
              )}
            </span>
            <span className="google-drive-change-badge local">
              {nls.localize(
                'rockit/remoteStorage/changesLocalCount',
                '{0} local',
                localCount,
              )}
            </span>
          </div>
        </div>

        {conflictPaths.length > 0 && this.renderResolutionSummary(conflictPaths)}
        {review.preservedResolutionCount > 0 && (
          <div className="google-drive-changes-preserved">
            <span className="codicon codicon-history" />{' '}
            {nls.localize(
              'rockit/remoteStorage/changesPreserved',
              'Preserved {0} compatible decision(s) from the previous {1} revision.',
              review.preservedResolutionCount,
              review.providerLabel,
            )}
          </div>
        )}

        <div className="google-drive-changes-filters" role="tablist">
          {this.filterButton(
            'remote',
            nls.localize('rockit/remoteStorage/changesRemote', 'Remote changes'),
          )}
          {this.filterButton(
            'local',
            nls.localize('rockit/remoteStorage/changesLocal', 'Local context'),
          )}
          {this.filterButton(
            'all',
            nls.localize('rockit/remoteStorage/changesAll', 'All changes'),
          )}
        </div>

        <div className="google-drive-changes-list">
          {entries.length > 0 ? (
            entries.map((entry) => this.renderEntry(entry))
          ) : (
            <div className="google-drive-changes-empty-filter">
              {nls.localize(
                'rockit/remoteStorage/changesNoFilterResults',
                'No changes in this category.',
              )}
            </div>
          )}
        </div>

        {review.error && (
          <div className="google-drive-changes-error" role="alert">
            <span className="codicon codicon-error" /> {review.error}
          </div>
        )}
        {review.phase === 'applied' && (
          <div className="google-drive-changes-applied">
            <span className="codicon codicon-check" />{' '}
            {nls.localize(
              'rockit/remoteStorage/changesApplied',
              'Combined changes are displayed in the editor. Save to upload them to {0}.',
              review.providerLabel,
            )}
          </div>
        )}

        <div className="google-drive-changes-actions">
          <button
            className="theia-button secondary"
            disabled={busy}
            onClick={() => void this.reviewService.hide()}
          >
            {nls.localize('rockit/remoteStorage/changesLater', 'Later')}
          </button>
          <button
            className="theia-button secondary"
            disabled={busy}
            onClick={() => void this.reviewService.reload()}
          >
            {nls.localize(
              'rockit/remoteStorage/remoteChangeReloadDiscard',
              'Discard & reload',
            )}
          </button>
          <button
            className="theia-button main"
            disabled={review.phase !== 'ready' || unresolvedConflicts > 0}
            onClick={() => void this.reviewService.apply()}
          >
            {review.phase === 'applying'
              ? nls.localize('rockit/remoteStorage/changesApplying', 'Applying…')
              : unresolvedConflicts > 0
                ? nls.localize(
                    'rockit/remoteStorage/changesUnresolved',
                    'Resolve {0} conflict(s)',
                    unresolvedConflicts,
                  )
                : nls.localize(
                    'rockit/remoteStorage/changesApply',
                    'Apply combined preview',
                  )}
          </button>
        </div>
      </div>
    )
  }

  protected updateTitle(review: RemoteChangesReviewState | undefined): void {
    const label = review
      ? nls.localize(
          'rockit/remoteStorage/changesTitleWithProvider',
          'Remote Changes - {0}',
          review.providerLabel,
        )
      : RemoteChangesWidget.LABEL
    this.title.label = label
    this.title.caption = label
  }

  protected filterButton(filter: ChangeFilter, label: string): React.ReactNode {
    return (
      <button
        className={`google-drive-changes-filter ${this.filter === filter ? 'selected' : ''}`}
        role="tab"
        aria-selected={this.filter === filter}
        onClick={() => {
          this.filter = filter
          this.update()
        }}
      >
        {label}
      </button>
    )
  }

  protected filteredEntries(entries: RemoteChangeEntry[]): RemoteChangeEntry[] {
    if (this.filter === 'all') {
      return entries
    }
    return entries.filter((entry) =>
      this.filter === 'remote'
        ? entry.source === 'remote' ||
          entry.source === 'both' ||
          entry.source === 'conflict'
        : entry.source === 'local' ||
          entry.source === 'both' ||
          entry.source === 'conflict',
    )
  }

  protected renderEntry(entry: RemoteChangeEntry): React.ReactNode {
    const title =
      entry.entityLabel ||
      entry.entityId ||
      nls.localize('rockit/remoteStorage/changesMetadata', 'RO-Crate metadata')
    const property = entry.property
      ? this.humanizeProperty(entry.property)
      : entry.kind === 'added'
        ? nls.localize('rockit/remoteStorage/changesEntityAdded', 'Entity added')
        : entry.kind === 'removed'
          ? nls.localize(
              'rockit/remoteStorage/changesEntityRemoved',
              'Entity removed',
            )
          : nls.localize(
              'rockit/remoteStorage/changesEntityChanged',
              'Entity changed',
            )
    return (
      <section
        className="google-drive-change-entry"
        key={`${entry.path}:${entry.source}`}
      >
        <div className="google-drive-change-entry-heading">
          <div>
            <strong>{title}</strong>
            {entry.entityId && entry.entityLabel !== entry.entityId && (
              <span className="google-drive-change-entity-id">{entry.entityId}</span>
            )}
          </div>
          <span className={`google-drive-change-badge ${entry.source}`}>
            {this.sourceLabel(entry.source)}
          </span>
        </div>
        <div className="google-drive-change-property">{property}</div>
        {entry.source === 'conflict' && (
          <div className="google-drive-conflict-description">
            {this.conflictDescription(entry)}
          </div>
        )}
        <div className="google-drive-change-values">
          {this.renderValue(
            nls.localize('rockit/remoteStorage/changesBefore', 'Before'),
            entry.baseValue,
            entry.baseValue === undefined,
          )}
          {(entry.source === 'remote' ||
            entry.source === 'both' ||
            entry.source === 'conflict') &&
            this.renderValue(
              this.review?.providerLabel ??
                nls.localize('rockit/remoteStorage/remoteValue', 'Remote'),
              entry.remoteValue,
              entry.remoteValue === undefined,
            )}
          {(entry.source === 'local' ||
            entry.source === 'both' ||
            entry.source === 'conflict') &&
            this.renderValue(
              nls.localize('rockit/remoteStorage/changesLocalValue', 'Local'),
              entry.localValue,
              entry.localValue === undefined,
            )}
          {entry.source !== 'conflict' &&
            this.renderValue(
              nls.localize('rockit/remoteStorage/changesResult', 'Result'),
              entry.resultValue,
              entry.resultValue === undefined,
            )}
        </div>
        {this.isResolvableConflict(entry) && this.renderConflictChoices(entry)}
      </section>
    )
  }

  protected renderConflictChoices(entry: RemoteChangeEntry): React.ReactNode {
    const selected = this.review?.resolutions[entry.path]
    return (
      <div className="google-drive-conflict-choices">
        <span>
          {nls.localize(
            'rockit/remoteStorage/changesChooseValue',
            'Choose the value to keep:',
          )}
        </span>
        <button
          className={`theia-button secondary ${selected?.source === 'local' ? 'selected' : ''}`}
          aria-pressed={selected?.source === 'local'}
          onClick={() => this.reviewService.choose(entry.path, 'local')}
        >
          {nls.localize('rockit/remoteStorage/changesKeepLocal', 'Keep local')}
        </button>
        <button
          className={`theia-button secondary ${selected?.source === 'remote' ? 'selected' : ''}`}
          aria-pressed={selected?.source === 'remote'}
          onClick={() => this.reviewService.choose(entry.path, 'remote')}
        >
          {nls.localize(
            'rockit/remoteStorage/changesUseRemote',
            'Use {0}',
            this.review?.providerLabel ?? 'remote',
          )}
        </button>
        <button
          className={`theia-button secondary ${selected?.source === 'custom' ? 'selected' : ''}`}
          aria-pressed={selected?.source === 'custom'}
          onClick={() => this.toggleCustomEditor(entry)}
        >
          {nls.localize(
            'rockit/remoteStorage/changesCustomValue',
            'Custom value…',
          )}
        </button>
        {this.renderListChoices(entry)}
        {this.renderCustomEditor(entry)}
      </div>
    )
  }

  protected renderResolutionSummary(conflictPaths: readonly string[]): React.ReactNode {
    const resolutions = this.review?.resolutions ?? {}
    const counts = { local: 0, remote: 0, custom: 0 }
    for (const path of conflictPaths) {
      const source = resolutions[path]?.source
      if (source) {
        ++counts[source]
      }
    }
    const resolved = counts.local + counts.remote + counts.custom
    return (
      <div className="google-drive-resolution-summary">
        <strong>
          {nls.localize(
            'rockit/remoteStorage/changesResolutionSummary',
            'Resolved {0} of {1}',
            resolved,
            conflictPaths.length,
          )}
        </strong>
        <span>
          {nls.localize(
            'rockit/remoteStorage/changesResolutionCounts',
            '{0} local · {1} {2} · {3} custom',
            counts.local,
            counts.remote,
            this.review?.providerLabel ?? 'remote',
            counts.custom,
          )}
        </span>
        <div className="google-drive-resolution-bulk-actions">
          <button
            className="theia-button secondary"
            disabled={this.review?.phase !== 'ready'}
            onClick={() => this.reviewService.chooseAll('local')}
          >
            {nls.localize(
              'rockit/remoteStorage/changesKeepAllLocal',
              'Keep all local',
            )}
          </button>
          <button
            className="theia-button secondary"
            disabled={this.review?.phase !== 'ready'}
            onClick={() => this.reviewService.chooseAll('remote')}
          >
            {nls.localize(
              'rockit/remoteStorage/changesUseAllRemote',
              'Use all {0}',
              this.review?.providerLabel ?? 'remote',
            )}
          </button>
        </div>
      </div>
    )
  }

  protected conflictDescription(entry: RemoteChangeEntry): string {
    if (entry.localValue === undefined && entry.remoteValue !== undefined) {
      return nls.localize(
        'rockit/remoteStorage/changesDeletedLocalEditedRemote',
        'Deleted locally, but edited in {0}.',
        this.review?.providerLabel ?? 'remote storage',
      )
    }
    if (entry.remoteValue === undefined && entry.localValue !== undefined) {
      return nls.localize(
        'rockit/remoteStorage/changesEditedLocalDeletedRemote',
        'Edited locally, but deleted in {0}.',
        this.review?.providerLabel ?? 'remote storage',
      )
    }
    if (entry.baseValue === undefined) {
      return nls.localize(
        'rockit/remoteStorage/changesAddedDifferently',
        'Added differently in both versions.',
      )
    }
    return nls.localize(
      'rockit/remoteStorage/changesEditedBoth',
      'Edited differently in both versions.',
    )
  }

  protected renderListChoices(entry: RemoteChangeEntry): React.ReactNode {
    if (!Array.isArray(entry.localValue) || !Array.isArray(entry.remoteValue)) {
      return undefined
    }
    const items = this.uniqueItems([...entry.localValue, ...entry.remoteValue])
    const resolution = this.review?.resolutions[entry.path]
    const selectedItems =
      resolution?.source === 'custom' && Array.isArray(resolution.value)
        ? resolution.value
        : resolution?.source === 'local'
          ? entry.localValue
          : resolution?.source === 'remote'
            ? entry.remoteValue
            : items
    const selectedKeys = new Set(selectedItems.map((item) => this.valueKey(item)))
    const localKeys = new Set(entry.localValue.map((item) => this.valueKey(item)))
    const remoteKeys = new Set(entry.remoteValue.map((item) => this.valueKey(item)))
    return (
      <div className="google-drive-list-resolution">
        <div className="google-drive-list-resolution-title">
          {nls.localize(
            'rockit/remoteStorage/changesListItems',
            'Select individual list items:',
          )}
        </div>
        {items.map((item) => {
          const key = this.valueKey(item)
          return (
            <label key={key}>
              <input
                type="checkbox"
                checked={selectedKeys.has(key)}
                onChange={() => this.toggleListItem(entry, item, items)}
              />
              <code>{this.formatCompactValue(item)}</code>
              {localKeys.has(key) && (
                <span className="google-drive-list-origin local">
                  {this.sourceLabel('local')}
                </span>
              )}
              {remoteKeys.has(key) && (
                <span className="google-drive-list-origin remote">
                  {this.sourceLabel('remote')}
                </span>
              )}
            </label>
          )
        })}
        <button
          className="theia-button secondary"
          onClick={() => this.reviewService.chooseCustom(entry.path, items)}
        >
          {nls.localize(
            'rockit/remoteStorage/changesCombineLists',
            'Use combined list',
          )}
        </button>
      </div>
    )
  }

  protected toggleListItem(
    entry: RemoteChangeEntry,
    item: unknown,
    union: unknown[],
  ): void {
    const resolution = this.review?.resolutions[entry.path]
    const current =
      resolution?.source === 'custom' && Array.isArray(resolution.value)
        ? [...resolution.value]
        : [...union]
    const key = this.valueKey(item)
    const index = current.findIndex((candidate) => this.valueKey(candidate) === key)
    if (index >= 0) {
      current.splice(index, 1)
    } else {
      current.push(item)
    }
    this.reviewService.chooseCustom(entry.path, current)
  }

  protected toggleCustomEditor(entry: RemoteChangeEntry): void {
    if (this.customEditors.has(entry.path)) {
      this.customEditors.delete(entry.path)
    } else {
      this.customEditors.add(entry.path)
      if (!this.customDrafts.has(entry.path)) {
        const selected = this.review?.resolutions[entry.path]
        const initial = selected?.source === 'custom' ? selected.value : entry.localValue
        this.customDrafts.set(entry.path, JSON.stringify(initial, undefined, 2) ?? 'null')
      }
    }
    this.update()
  }

  protected renderCustomEditor(entry: RemoteChangeEntry): React.ReactNode {
    if (!this.customEditors.has(entry.path)) {
      return undefined
    }
    return (
      <div className="google-drive-custom-resolution">
        <textarea
          rows={5}
          value={this.customDrafts.get(entry.path) ?? ''}
          aria-label={nls.localize(
            'rockit/remoteStorage/changesCustomValueEditor',
            'Custom JSON value',
          )}
          onChange={(event) => {
            this.customDrafts.set(entry.path, event.currentTarget.value)
            this.customErrors.delete(entry.path)
            this.update()
          }}
        />
        {this.customErrors.get(entry.path) && (
          <div className="google-drive-custom-error">
            {this.customErrors.get(entry.path)}
          </div>
        )}
        <button
          className="theia-button main"
          onClick={() => this.applyCustomDraft(entry.path)}
        >
          {nls.localize(
            'rockit/remoteStorage/changesApplyCustom',
            'Use custom value',
          )}
        </button>
      </div>
    )
  }

  protected applyCustomDraft(path: string): void {
    try {
      const value = JSON.parse(this.customDrafts.get(path) ?? '') as unknown
      this.customErrors.delete(path)
      this.reviewService.chooseCustom(path, value)
    } catch (error) {
      this.customErrors.set(
        path,
        nls.localize(
          'rockit/remoteStorage/changesCustomInvalid',
          'Enter a valid JSON value: {0}',
          error instanceof Error ? error.message : String(error),
        ),
      )
      this.update()
    }
  }

  protected uniqueItems(items: unknown[]): unknown[] {
    const seen = new Set<string>()
    return items.filter((item) => {
      const key = this.valueKey(item)
      if (seen.has(key)) {
        return false
      }
      seen.add(key)
      return true
    })
  }

  protected valueKey(value: unknown): string {
    return JSON.stringify(value) ?? String(value)
  }

  protected formatCompactValue(value: unknown): string {
    return typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value))
  }

  protected isResolvableConflict(entry: RemoteChangeEntry): boolean {
    return (
      this.review?.preview.status === 'conflict' &&
      Boolean(this.review.preview.conflict.conflictingPaths?.includes(entry.path))
    )
  }

  protected renderValue(
    label: string,
    value: unknown,
    missing: boolean,
  ): React.ReactNode {
    const rendered = missing
      ? nls.localize('rockit/remoteStorage/changesNotPresent', 'Not present')
      : this.formatValue(value)
    return (
      <div className="google-drive-change-value">
        <span>{label}</span>
        {rendered.length > 240 ? (
          <details>
            <summary>
              {nls.localize(
                'rockit/remoteStorage/changesShowValue',
                'Show value',
              )}
            </summary>
            <pre>{rendered}</pre>
          </details>
        ) : (
          <pre>{rendered}</pre>
        )}
      </div>
    )
  }

  protected formatValue(value: unknown): string {
    if (value === undefined) {
      return nls.localize('rockit/remoteStorage/changesRemoved', 'Removed')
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

  protected sourceLabel(source: RemoteChangeEntry['source']): string {
    switch (source) {
      case 'remote':
        return nls.localize(
          'rockit/remoteStorage/changesSourceRemote',
          '{0}',
          (this.review?.providerLabel ?? 'REMOTE').toLocaleUpperCase(),
        )
      case 'local':
        return nls.localize('rockit/remoteStorage/changesSourceLocal', 'LOCAL')
      case 'both':
        return nls.localize('rockit/remoteStorage/changesSourceBoth', 'BOTH')
      case 'conflict':
        return nls.localize(
          'rockit/remoteStorage/changesSourceConflict',
          'CONFLICT',
        )
    }
  }
}
