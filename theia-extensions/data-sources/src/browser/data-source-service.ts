// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { Emitter, Event } from '@theia/core/lib/common/event'
import { StorageService } from '@theia/core/lib/browser/storage-service'
import URI from '@theia/core/lib/common/uri'
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify'

const STORAGE_KEY = 'rockit:data-sources'

@injectable()
export class DataSourceService {
  @inject(StorageService)
  protected readonly storageService: StorageService

  protected readonly onDidChangeEmitter = new Emitter<void>()
  readonly onDidChange: Event<void> = this.onDidChangeEmitter.event

  protected sources: URI[] = []
  protected readyPromise: Promise<void> = Promise.resolve()

  @postConstruct()
  protected init(): void {
    this.readyPromise = this.load()
  }

  get ready(): Promise<void> {
    return this.readyPromise
  }

  getAll(): readonly URI[] {
    return this.sources
  }

  /** Re-resolve roots in the explorer after a mounted local folder returns. */
  refresh(): void {
    this.onDidChangeEmitter.fire()
  }

  async add(uri: URI): Promise<void> {
    await this.readyPromise
    const normalized = uri.toString()
    if (this.sources.some((existing) => existing.toString() === normalized)) {
      return
    }
    const next = [...this.sources, uri]
    await this.persist(next)
    this.sources = next
    this.onDidChangeEmitter.fire()
  }

  async remove(uri: URI): Promise<void> {
    await this.readyPromise
    const normalized = uri.toString()
    const next = this.sources.filter((existing) => existing.toString() !== normalized)
    if (next.length === this.sources.length) {
      return
    }
    await this.persist(next)
    this.sources = next
    this.onDidChangeEmitter.fire()
  }

  protected async load(): Promise<void> {
    const stored = await this.storageService.getData<string[]>(STORAGE_KEY)
    this.sources = (stored ?? []).map((value) => new URI(value))
  }

  protected async persist(sources: readonly URI[]): Promise<void> {
    await this.storageService.setData(
      STORAGE_KEY,
      sources.map((value) => value.toString()),
    )
  }
}
