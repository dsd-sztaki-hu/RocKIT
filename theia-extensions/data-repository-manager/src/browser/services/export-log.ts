// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

export type ExportLogAction = 'create' | 'update' | 'sync';
export type ExportLogStatus = 'success' | 'failed' | 'cancelled';

interface ExportLogEvent {
    action: ExportLogAction;
    timestamp?: string;
    crosswalkFile?: string;
    status: ExportLogStatus;
}

export interface ExportLogEntry {
    repositoryId?: string;
    target: string;
    repository: string;
    mappingFile: string;
    recordId?: string;
    crosswalkFile?: string;
    datasetName?: string;
    collectionId?: string;
    status?: ExportLogStatus;
    errorMessage?: string;
    /** Derived compatibility fields used by the existing export services. */
    syncType: ExportLogAction;
    lastSuccessfulActionAt?: string;
    [key: string]: unknown;
}

export function normalizeExportLogEntries(value: unknown): ExportLogEntry[] {
    if (!Array.isArray(value)) {
        return [];
    }
    const grouped = new Map<string, ExportLogEntry>();
    for (const candidate of value) {
        if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
            continue;
        }
        const record = candidate as Record<string, unknown>;
        const target = stringValue(record.target);
        const repository = stringValue(record.repository);
        const mappingFile = stringValue(record.mappingFile);
        const recordId = stringValue(record.recordId);
        if (!target || !repository || (!mappingFile && !recordId)) {
            continue;
        }
        const events = readEvents(record);
        if (!events.length) {
            continue;
        }
        const { syncedAt: _syncedAt, ...normalizedRecord } = record;
        const key = `${optionalString(record.repositoryId) ? `id:${optionalString(record.repositoryId)}` : `url:${normalizeUrl(repository)}`}\n${recordId || mappingFile}`;
        const previous = grouped.get(key);
        const candidateLatest = events[events.length - 1];
        const latest = candidateLatest;
        const lastSuccessfulActionAt = latest.status === 'success'
            ? latest.timestamp
            : previous?.lastSuccessfulActionAt;
        grouped.set(key, {
            ...previous,
            ...normalizedRecord,
            target,
            repository,
            mappingFile,
            crosswalkFile: Object.prototype.hasOwnProperty.call(record, 'crosswalkFile')
                ? optionalString(record.crosswalkFile)
                : latest.crosswalkFile
                ?? previous?.crosswalkFile,
            datasetName: optionalString(record.datasetName) ?? previous?.datasetName,
            status: latest.status,
            errorMessage: latest.status === 'failed' ? optionalString(record.errorMessage) ?? '' : '',
            syncType: latest.action,
            ...(lastSuccessfulActionAt ? { lastSuccessfulActionAt } : {})
        } as ExportLogEntry);
    }
    return Array.from(grouped.values());
}

export function appendExportLogEvent(
    entries: ExportLogEntry[],
    entry: ExportLogEntry
): ExportLogEntry[] {
    const assigned = entry.repositoryId ? entries.map(previous =>
        !previous.repositoryId && normalizeUrl(previous.repository) === normalizeUrl(entry.repository) &&
        previous.mappingFile === entry.mappingFile
            ? { ...previous, repositoryId: entry.repositoryId } : previous) : entries;
    return normalizeExportLogEntries([...assigned, entry]);
}

export function serializeExportLogEntries(entries: ExportLogEntry[]): object[] {
    return normalizeExportLogEntries(entries).map(entry => {
        const {
            syncType,
            mappingFile,
            log: _log,
            lastSuccessfulActionAt: _lastSuccessfulActionAt,
            syncedAt: _syncedAt,
            ...record
        } = entry as ExportLogEntry & {
            log?: unknown;
            lastSuccessfulActionAt?: unknown;
            syncedAt?: unknown;
        };
        return {
            ...record,
            ...(mappingFile ? { mappingFile } : {}),
            syncType,
            ...(entry.lastSuccessfulActionAt
                ? { lastSuccessfulActionAt: entry.lastSuccessfulActionAt }
                : {})
        };
    });
}

function readEvents(record: Record<string, unknown>): ExportLogEvent[] {
    const events: ExportLogEvent[] = [];
    if (Array.isArray(record.log)) {
        for (const item of record.log) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
                continue;
            }
            const event = item as Record<string, unknown>;
            const action = event.action;
            const timestamp = stringValue(event.timestamp);
            if ((action === 'create' || action === 'update' || action === 'sync') && timestamp) {
                const crosswalkFile = optionalString(event.crosswalkFile) ?? optionalString(record.crosswalkFile);
                events.push({
                    action,
                    timestamp,
                    status: readStatus(event.status) ?? readStatus(record.status) ?? 'success',
                    ...(crosswalkFile ? { crosswalkFile } : {})
                });
            }
        }
    }
    const legacyAction = record.syncType;
    const timestamp = stringValue(record.lastSuccessfulActionAt) || stringValue(record.syncedAt);
    const status = readStatus(record.status) ?? 'success';
    if ((legacyAction === 'create' || legacyAction === 'update' || legacyAction === 'sync') && (timestamp || status !== 'success')) {
        const crosswalkFile = optionalString(record.crosswalkFile);
        events.push({
            action: legacyAction,
            timestamp,
            status,
            ...(crosswalkFile ? { crosswalkFile } : {})
        });
    }
    return uniqueEvents(events);
}

function uniqueEvents(events: ExportLogEvent[]): ExportLogEvent[] {
    return Array.from(
        new Map(events.map(event => [`${event.timestamp}\n${event.action}\n${event.crosswalkFile ?? ''}\n${event.status}`, event])).values()
    ).sort((a, b) => (a.timestamp ?? '').localeCompare(b.timestamp ?? ''));
}

function normalizeUrl(value: string): string {
    return value.trim().replace(/\/+$/, '').toLowerCase();
}

function stringValue(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function optionalString(value: unknown): string | undefined {
    const result = stringValue(value);
    return result || undefined;
}

function readStatus(value: unknown): ExportLogStatus | undefined {
    return value === 'success' || value === 'failed' || value === 'cancelled'
        ? value
        : undefined;
}

/** Match the account ID when available; older records retain URL-based matching. */
export function matchesExportRepository(
    entry: { repository: string; repositoryId?: string },
    repository: { id: string; baseUrl: string }
): boolean {
    return entry.repositoryId
        ? entry.repositoryId === repository.id
        : normalizeUrl(entry.repository) === normalizeUrl(repository.baseUrl);
}
