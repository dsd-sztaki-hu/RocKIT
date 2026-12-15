// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { inject, injectable } from 'inversify';
import { SchemaValidator, ValidationError, MetadataProfileManager } from 'rockit-common/lib/browser';
import {
  validateEntities as runEntityValidation,
  validate,
  type CompiledInputRule,
} from './ro-crate-validator';
import { AppStateService } from 'app-state/lib/browser/state/app-state-service';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import URI from '@theia/core/lib/common/uri';
import { FileUri } from '@theia/core/lib/common/file-uri';

type ValidationMode = 'full' | 'incremental' | 'cached';

@injectable()
export class SchemaValidatorService implements SchemaValidator {
  @inject(MetadataProfileManager) protected readonly profileManagerService: MetadataProfileManager;
  @inject(AppStateService) protected readonly appStateService: AppStateService;
  @inject(FileService) protected readonly fileService: FileService;
  @inject(WorkspaceService) protected readonly workspaceService: WorkspaceService;

  protected lastBaseProfileRef?: Record<string, any>;
  protected lastProfileListRef: any;
  protected lastProfileContentById = new Map<string, any>();
  protected lastCompleteProfileRef?: Record<string, any>;
  protected contextRevision = 0;

  protected previousEntityHashes = new Map<string, string>();
  protected previousErrorsByEntity = new Map<string, ValidationError[]>();
  protected readonly compiledRuleCache = new Map<string, CompiledInputRule[]>();

  protected activeValidationController?: AbortController;
  protected activeFullSweepController?: AbortController;

  protected lastRunMode: ValidationMode = 'full';

  getLastRunMode(): ValidationMode {
    return this.lastRunMode;
  }

  invalidateEntities(entityIds: string[] | Set<string>): void {
    for (const rawId of entityIds) {
      const id = typeof rawId === 'string' ? rawId.trim() : '';
      if (!id) {
        continue;
      }
      this.previousEntityHashes.delete(id);
    }
  }

  protected getCacheNamespace(): string {
    return `ctx:${this.contextRevision}`;
  }

  protected normalizeEntityId(entity: Record<string, any>, index: number): string {
    const id = entity?.['@id'];
    if (typeof id === 'string' && id.trim().length > 0) {
      return id.trim();
    }
    return `__index:${index}`;
  }

  protected hashEntity(entity: Record<string, any>): string {
    try {
      return JSON.stringify(entity);
    } catch {
      return String(entity?.['@id'] ?? '');
    }
  }

  protected collectEntityHashes(crate: Record<string, any>): Map<string, string> {
    const graph = Array.isArray(crate?.['@graph']) ? (crate['@graph'] as Record<string, any>[]) : [];
    const hashes = new Map<string, string>();

    for (let index = 0; index < graph.length; index += 1) {
      const entity = graph[index];
      if (!entity || typeof entity !== 'object') {
        continue;
      }
      const id = this.normalizeEntityId(entity, index);
      hashes.set(id, this.hashEntity(entity));
    }

    return hashes;
  }

  protected collectTargetEntityHashes(
    crate: Record<string, any>,
    targetEntityIds: Set<string>,
  ): { hashes: Map<string, string>; removedIds: Set<string>; scannedCount: number } {
    const graph = Array.isArray(crate?.['@graph']) ? (crate['@graph'] as Record<string, any>[]) : [];
    const hashes = new Map<string, string>();
    const foundIds = new Set<string>();
    let scannedCount = 0;

    if (targetEntityIds.size === 0) {
      return { hashes, removedIds: new Set<string>(), scannedCount };
    }

    for (let index = 0; index < graph.length; index += 1) {
      scannedCount += 1;
      const entity = graph[index];
      if (!entity || typeof entity !== 'object') {
        continue;
      }

      const id = this.normalizeEntityId(entity, index);
      if (!targetEntityIds.has(id)) {
        continue;
      }

      hashes.set(id, this.hashEntity(entity));
      foundIds.add(id);
      if (foundIds.size >= targetEntityIds.size) {
        break;
      }
    }

    const removedIds = new Set<string>();
    for (const id of targetEntityIds) {
      if (!foundIds.has(id)) {
        removedIds.add(id);
      }
    }

    return { hashes, removedIds, scannedCount };
  }

  protected getProfileContentById(profileList: any): Map<string, any> {
    const byId = new Map<string, any>();
    if (!Array.isArray(profileList)) {
      return byId;
    }

    for (const item of profileList) {
      const id = typeof item?.id === 'string' ? item.id.trim() : '';
      if (id) {
        byId.set(id, item?.content);
      }
    }
    return byId;
  }

  protected extractConformsToIds(entity: Record<string, any>): string[] {
    const value: any = entity?.conformsTo;
    const entries = value ? (Array.isArray(value) ? value : [value]) : [];
    return entries
      .map((entry: any) => {
        if (typeof entry === 'string') {
          return entry.trim();
        }
        if (entry && typeof entry === 'object') {
          const id = entry['@id'] ?? entry.id;
          return typeof id === 'string' ? id.trim() : '';
        }
        return '';
      })
      .filter((id: string) => id.length > 0);
  }

  protected collectEntityIdsForProfiles(
    crate: Record<string, any>,
    profileIds: Set<string>,
  ): Set<string> {
    const result = new Set<string>();
    if (profileIds.size === 0) {
      return result;
    }

    const graph = Array.isArray(crate?.['@graph']) ? (crate['@graph'] as Record<string, any>[]) : [];
    for (let index = 0; index < graph.length; index += 1) {
      const entity = graph[index];
      if (!entity || typeof entity !== 'object') {
        continue;
      }
      const conformsToIds = this.extractConformsToIds(entity);
      if (conformsToIds.some((id) => profileIds.has(id))) {
        result.add(this.normalizeEntityId(entity, index));
      }
    }
    return result;
  }

  protected refreshValidationContext(
    baseProfile: Record<string, any>,
    profileList: any,
    completeProfile: Record<string, any> | undefined,
  ): { changed: boolean; forceFull: boolean; affectedProfileIds: Set<string> } {
    const nextProfileContentById = this.getProfileContentById(profileList);
    const affectedProfileIds = new Set<string>();
    for (const [id, content] of nextProfileContentById.entries()) {
      if (this.lastProfileContentById.get(id) !== content) {
        affectedProfileIds.add(id);
      }
    }
    for (const id of this.lastProfileContentById.keys()) {
      if (!nextProfileContentById.has(id)) {
        affectedProfileIds.add(id);
      }
    }

    const forceFull =
      this.lastBaseProfileRef !== baseProfile ||
      this.lastCompleteProfileRef !== completeProfile;

    const changed = forceFull || affectedProfileIds.size !== 0;

    if (!changed) {
      this.lastProfileListRef = profileList;
      this.lastProfileContentById = nextProfileContentById;
      return { changed: false, forceFull: false, affectedProfileIds };
    }

    this.contextRevision += 1;
    this.lastBaseProfileRef = baseProfile;
    this.lastProfileListRef = profileList;
    this.lastProfileContentById = nextProfileContentById;
    this.lastCompleteProfileRef = completeProfile;
    this.compiledRuleCache.clear();
    return { changed: true, forceFull, affectedProfileIds };
  }

  protected computeDiff(
    currentHashes: Map<string, string>,
  ): { changedIds: Set<string>; removedIds: Set<string> } {
    const changedIds = new Set<string>();
    const removedIds = new Set<string>();

    for (const [id, hash] of currentHashes.entries()) {
      if (this.previousEntityHashes.get(id) !== hash) {
        changedIds.add(id);
      }
    }

    for (const previousId of this.previousEntityHashes.keys()) {
      if (!currentHashes.has(previousId)) {
        changedIds.add(previousId);
        removedIds.add(previousId);
      }
    }

    return { changedIds, removedIds };
  }

  protected abortActiveValidation(): void {
    if (this.activeValidationController && !this.activeValidationController.signal.aborted) {
      this.activeValidationController.abort();
    }
    this.activeValidationController = undefined;
  }

  protected abortActiveFullSweep(): void {
    if (this.activeFullSweepController && !this.activeFullSweepController.signal.aborted) {
      this.activeFullSweepController.abort();
    }
    this.activeFullSweepController = undefined;
  }

  protected toErrorMap(errors: ValidationError[] | undefined): Map<string, ValidationError[]> {
    const map = new Map<string, ValidationError[]>();
    for (const error of errors ?? []) {
      const id = typeof error?.entityId === 'string' ? error.entityId : '';
      if (!id) {
        continue;
      }
      const current = map.get(id);
      if (current) {
        current.push(error);
      } else {
        map.set(id, [error]);
      }
    }
    return map;
  }

  protected flattenErrorMap(map: Map<string, ValidationError[]>): ValidationError[] {
    const result: ValidationError[] = [];
    for (const errors of map.values()) {
      result.push(...errors);
    }
    return result;
  }

  protected hasLocalPayloadType(entity: Record<string, any>): boolean {
    const rawTypes = Array.isArray(entity?.['@type']) ? entity['@type'] : [entity?.['@type']];
    return rawTypes.some((rawType: unknown) => {
      const localName = String(rawType ?? '').split(/[\/#]/).pop()?.toLowerCase();
      return localName === 'file' || localName === 'dataset';
    });
  }

  protected collectStringReferences(value: unknown): string[] {
    if (typeof value === 'string') {
      return value.trim() ? [value.trim()] : [];
    }
    if (Array.isArray(value)) {
      return value.flatMap(item => this.collectStringReferences(item));
    }
    if (value && typeof value === 'object') {
      return this.collectStringReferences((value as Record<string, unknown>)['@id']);
    }
    return [];
  }

  protected toLocalPayloadUri(rootUri: URI, value: string): URI | undefined {
    const trimmed = value.trim();
    if (!trimmed || trimmed === '.' || trimmed === './' ||
        trimmed.startsWith('#') || trimmed.startsWith('_:')) {
      return trimmed === '.' || trimmed === './' ? rootUri : undefined;
    }
    if (/^file:\/\//i.test(trimmed)) {
      return new URI(trimmed);
    }
    if (/^[a-zA-Z]:[\\/]/.test(trimmed) ||
        /^[/\\]{2}[^/\\]/.test(trimmed) ||
        /^\/[^/]/.test(trimmed)) {
      return new URI(FileUri.create(trimmed).toString());
    }
    if (/^[a-z][a-z\d+.-]*:/i.test(trimmed)) {
      return undefined;
    }
    // Entity IDs are URI references; resolve expects a decoded filesystem path.
    // Decode once so a literal percent escape in a filename remains literal.
    let relativePath = trimmed;
    try {
      relativePath = decodeURIComponent(trimmed);
    } catch {
      // Also accept existing, unencoded paths containing a literal percent sign.
    }
    const resolved = rootUri.resolve(relativePath).normalizePath();
    return rootUri.isEqualOrParent(resolved) ? resolved : undefined;
  }

  protected payloadError(entity: Record<string, any>, id: string): ValidationError {
    const rawType = Array.isArray(entity['@type']) ? entity['@type'][0] : entity['@type'];
    const entityType = String(rawType ?? '').split(/[\/#]/).pop() || String(rawType ?? '');
    let displayPath = id;
    try {
      displayPath = decodeURIComponent(id);
    } catch {
      // Keep malformed URI references readable without interrupting validation.
    }
    return {
      path: `$.@graph[${id}].@id`,
      entityId: id,
      entityType,
      fieldName: '@id',
      fieldLabel: 'Local path',
      error: `Local file or folder not found: “${displayPath}”. It may have been moved, renamed, or deleted outside RocKIT.`,
      error_hu: `A helyi fájl vagy mappa nem található: „${displayPath}”. Lehetséges, hogy a RocKIT-en kívül áthelyezték, átnevezték vagy törölték.`,
      errorCode: 'LOCAL_PAYLOAD_NOT_FOUND',
    };
  }

  protected async validateLocalPayloads(
    crate: Record<string, any>,
    targetEntityIds?: Set<string>,
  ): Promise<ValidationError[]> {
    const rootUri: URI | undefined = this.workspaceService.tryGetRoots()?.[0]?.resource;
    const graph = Array.isArray(crate?.['@graph']) ? crate['@graph'] : [];
    if (!rootUri || !this.fileService || graph.length === 0) {
      return [];
    }

    const errors: ValidationError[] = [];
    await Promise.all(graph.map(async (entity: Record<string, any>) => {
      const id = typeof entity?.['@id'] === 'string' ? entity['@id'].trim() : '';
      if (!this.hasLocalPayloadType(entity) || !id ||
          (targetEntityIds && !targetEntityIds.has(id))) {
        return;
      }

      const values = [id];
      const rawTypes = Array.isArray(entity['@type']) ? entity['@type'] : [entity['@type']];
      const isFile = rawTypes.some((rawType: unknown) =>
        String(rawType ?? '').split(/[\/#]/).pop()?.toLowerCase() === 'file');
      if (isFile) {
        for (const property of ['contentUrl', 'url', 'sameAs']) {
          values.push(...this.collectStringReferences(entity[property]));
        }
      }

      const seen = new Set<string>();
      const payloadUris = values
        .map(value => this.toLocalPayloadUri(rootUri, value))
        .filter((uri): uri is URI => Boolean(uri))
        .filter(uri => {
          const key = uri.toString();
          if (seen.has(key)) {
            return false;
          }
          seen.add(key);
          return true;
        });
      if (payloadUris.length === 0) {
        return;
      }

      const existence = await Promise.all(payloadUris.map(uri => this.fileService.exists(uri)));
      if (!existence.some(Boolean)) {
        errors.push(this.payloadError(entity, id));
      }
    }));
    return errors;
  }

  protected async withLocalPayloadErrors(
    crate: Record<string, any>,
    schemaErrors: ValidationError[] | undefined,
    targetEntityIds?: Set<string>,
  ): Promise<ValidationError[] | undefined> {
    const payloadErrors = await this.validateLocalPayloads(crate, targetEntityIds);
    const combined = [...(schemaErrors ?? []), ...payloadErrors];
    return combined.length ? combined : undefined;
  }

  protected applyFullResult(
    errors: ValidationError[] | undefined,
    currentHashes: Map<string, string>,
  ): ValidationError[] | undefined {
    this.previousErrorsByEntity = this.toErrorMap(errors);
    this.previousEntityHashes = currentHashes;

    const flattened = this.flattenErrorMap(this.previousErrorsByEntity);
    return flattened.length ? flattened : undefined;
  }

  protected applyIncrementalResult(
    changedIds: Set<string>,
    removedIds: Set<string>,
    partialErrors: ValidationError[] | undefined,
    currentHashes: Map<string, string>,
  ): ValidationError[] | undefined {
    for (const id of changedIds) {
      this.previousErrorsByEntity.delete(id);
    }
    for (const id of removedIds) {
      this.previousErrorsByEntity.delete(id);
    }

    const nextErrorsByEntity = this.toErrorMap(partialErrors);
    for (const [id, errors] of nextErrorsByEntity.entries()) {
      this.previousErrorsByEntity.set(id, errors);
    }

    this.previousEntityHashes = currentHashes;

    const flattened = this.flattenErrorMap(this.previousErrorsByEntity);
    return flattened.length ? flattened : undefined;
  }

  protected applyTargetedResult(
    targetEntityIds: Set<string>,
    removedIds: Set<string>,
    partialErrors: ValidationError[] | undefined,
    targetHashes: Map<string, string>,
  ): ValidationError[] | undefined {
    for (const id of targetEntityIds) {
      this.previousErrorsByEntity.delete(id);
    }
    for (const id of removedIds) {
      this.previousEntityHashes.delete(id);
      this.previousErrorsByEntity.delete(id);
    }

    const nextErrorsByEntity = this.toErrorMap(partialErrors);
    for (const [id, errors] of nextErrorsByEntity.entries()) {
      this.previousErrorsByEntity.set(id, errors);
    }
    for (const [id, hash] of targetHashes.entries()) {
      this.previousEntityHashes.set(id, hash);
    }

    const flattened = this.flattenErrorMap(this.previousErrorsByEntity);
    return flattened.length ? flattened : undefined;
  }

  async validateEntitiesTargeted(
    crate: Record<string, any>,
    baseProfile: Record<string, any>,
    entityIds: string[] | Set<string>,
  ): Promise<ValidationError[] | undefined> {
    const targetEntityIds = new Set<string>();
    for (const rawId of entityIds) {
      const id = typeof rawId === 'string' ? rawId.trim() : '';
      if (id) {
        targetEntityIds.add(id);
      }
    }

    if (!crate || !Array.isArray(crate['@graph']) || !baseProfile || targetEntityIds.size === 0) {
      this.lastRunMode = 'incremental';
      return this.withLocalPayloadErrors(crate, this.flattenErrorMap(this.previousErrorsByEntity), targetEntityIds);
    }

    if (this.previousEntityHashes.size === 0) {
      return this.validateEntities(crate, baseProfile);
    }

    const profileList = this.appStateService.profileList;
    const completeProfile = this.appStateService.completeProfile;
    this.refreshValidationContext(baseProfile, profileList, completeProfile);

    const { hashes: targetHashes, removedIds } =
      this.collectTargetEntityHashes(crate, targetEntityIds);

    this.abortActiveValidation();
    this.abortActiveFullSweep();

    const controller = new AbortController();
    this.activeValidationController = controller;

    try {
      let partialErrors: ValidationError[] | undefined = undefined;
      if (targetHashes.size > 0) {
        partialErrors = await runEntityValidation(
          crate,
          baseProfile,
          profileList,
          this.profileManagerService,
          {
            targetEntityIds: new Set(targetHashes.keys()),
            signal: controller.signal,
            yieldEvery: 0,
            compiledRuleCache: this.compiledRuleCache,
            cacheNamespace: this.getCacheNamespace(),
            completeProfile,
          },
        );
      }

      this.lastRunMode = 'incremental';
      const result = this.applyTargetedResult(targetEntityIds, removedIds, partialErrors, targetHashes);

      return this.withLocalPayloadErrors(crate, result);
    } finally {
      if (this.activeValidationController === controller) {
        this.activeValidationController = undefined;
      }
    }
  }

  async validateEntities(
    crate: Record<string, any>,
    baseProfile: Record<string, any>,
  ): Promise<ValidationError[] | undefined> {
    if (!crate || !Array.isArray(crate['@graph']) || !baseProfile) {
      this.previousEntityHashes.clear();
      this.previousErrorsByEntity.clear();
      this.compiledRuleCache.clear();
      this.lastRunMode = 'full';
      return undefined;
    }

    const profileList = this.appStateService.profileList;
    const completeProfile = this.appStateService.completeProfile;
    const contextChange = this.refreshValidationContext(baseProfile, profileList, completeProfile);

    const currentHashes = this.collectEntityHashes(crate);

    const hasPreviousState = this.previousEntityHashes.size > 0;
    const { changedIds, removedIds } = this.computeDiff(currentHashes);
    const profileAffectedEntityIds = contextChange.forceFull
      ? new Set<string>()
      : this.collectEntityIdsForProfiles(crate, contextChange.affectedProfileIds);
    const invalidatedIds = new Set<string>(changedIds);
    for (const id of profileAffectedEntityIds) {
      invalidatedIds.add(id);
    }

    if (!contextChange.changed && hasPreviousState && changedIds.size === 0 && removedIds.size === 0) {
      this.lastRunMode = 'cached';
      const cached = this.flattenErrorMap(this.previousErrorsByEntity);
      return this.withLocalPayloadErrors(crate, cached.length ? cached : undefined);
    }

    this.abortActiveValidation();
    this.abortActiveFullSweep();

    const controller = new AbortController();
    this.activeValidationController = controller;

    try {
      const shouldRunFull =
        contextChange.forceFull ||
        !hasPreviousState ||
        invalidatedIds.size > Math.max(50, Math.floor(currentHashes.size * 0.6)) ||
        (contextChange.changed &&
          invalidatedIds.size === 0 &&
          contextChange.affectedProfileIds.size === 0);

      if (shouldRunFull) {
        const fullErrors = await runEntityValidation(
          crate,
          baseProfile,
          profileList,
          this.profileManagerService,
          {
            signal: controller.signal,
            yieldEvery: 75,
            compiledRuleCache: this.compiledRuleCache,
            cacheNamespace: this.getCacheNamespace(),
            completeProfile,
          },
        );

        this.lastRunMode = 'full';
        const result = this.applyFullResult(fullErrors, currentHashes);

        return this.withLocalPayloadErrors(crate, result);
      }

      const targetEntityIds = new Set<string>();
      for (const id of invalidatedIds) {
        if (currentHashes.has(id)) {
          targetEntityIds.add(id);
        }
      }

      let partialErrors: ValidationError[] | undefined = undefined;
      if (targetEntityIds.size > 0) {
        partialErrors = await runEntityValidation(
          crate,
          baseProfile,
          profileList,
          this.profileManagerService,
          {
            targetEntityIds,
            signal: controller.signal,
            yieldEvery: 75,
            compiledRuleCache: this.compiledRuleCache,
            cacheNamespace: this.getCacheNamespace(),
            completeProfile,
          },
        );
      }

      this.lastRunMode = 'incremental';
      const result = this.applyIncrementalResult(invalidatedIds, removedIds, partialErrors, currentHashes);

      return this.withLocalPayloadErrors(crate, result);
    } finally {
      if (this.activeValidationController === controller) {
        this.activeValidationController = undefined;
      }
    }
  }

  async validateEntitiesFull(
    crate: Record<string, any>,
    baseProfile: Record<string, any>,
  ): Promise<ValidationError[] | undefined> {
    if (!crate || !Array.isArray(crate['@graph']) || !baseProfile) {
      this.previousEntityHashes.clear();
      this.previousErrorsByEntity.clear();
      this.compiledRuleCache.clear();
      this.lastRunMode = 'full';
      return undefined;
    }

    const profileList = this.appStateService.profileList;
    const completeProfile = this.appStateService.completeProfile;
    this.refreshValidationContext(baseProfile, profileList, completeProfile);

    const currentHashes = this.collectEntityHashes(crate);

    this.abortActiveFullSweep();
    const controller = new AbortController();
    this.activeFullSweepController = controller;

    try {
      const fullErrors = await runEntityValidation(
        crate,
        baseProfile,
        profileList,
        this.profileManagerService,
        {
          signal: controller.signal,
          yieldEvery: 75,
          compiledRuleCache: this.compiledRuleCache,
          cacheNamespace: this.getCacheNamespace(),
          completeProfile,
        },
      );

      this.lastRunMode = 'full';
      const result = this.applyFullResult(fullErrors, currentHashes);

      return this.withLocalPayloadErrors(crate, result);
    } finally {
      if (this.activeFullSweepController === controller) {
        this.activeFullSweepController = undefined;
      }
    }
  }

  validate(entity: Record<string, any>, profile: Record<string, any>): ValidationError[] {
    return validate(entity, profile);
  }
}
