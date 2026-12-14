// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { Disposable } from '@theia/core/lib/common'
import { injectable } from '@theia/core/shared/inversify'

/**
 * A source type shown by the provider-neutral Add Data Source picker.
 *
 * Implementations own their selection and authorization workflow. The generic
 * contribution only presents the available types and invokes the selected one.
 */
export interface DataSourceTypeRegistration {
  id: string
  label: string
  description?: string
  order?: number
  add(): Promise<void>
}

@injectable()
export class DataSourceTypeRegistry {
  protected readonly registrations = new Map<
    string,
    DataSourceTypeRegistration
  >()

  register(registration: DataSourceTypeRegistration): Disposable {
    const normalized = this.normalize(registration)
    if (this.registrations.has(normalized.id)) {
      throw new Error(
        `Data source type '${normalized.id}' is already registered.`,
      )
    }
    this.registrations.set(normalized.id, normalized)

    return Disposable.create(() => {
      if (this.registrations.get(normalized.id) === normalized) {
        this.registrations.delete(normalized.id)
      }
    })
  }

  get(id: string): DataSourceTypeRegistration | undefined {
    return this.registrations.get(id)
  }

  getAll(): readonly DataSourceTypeRegistration[] {
    return Array.from(this.registrations.values()).sort(
      (left, right) =>
        (left.order ?? 0) - (right.order ?? 0) ||
        left.label.localeCompare(right.label) ||
        left.id.localeCompare(right.id),
    )
  }

  protected normalize(
    registration: DataSourceTypeRegistration,
  ): DataSourceTypeRegistration {
    if (!registration || typeof registration !== 'object') {
      throw new Error('Data source type registration must be an object.')
    }
    const id = registration.id?.trim()
    if (!id || !/^[a-z][a-z0-9.-]*$/.test(id)) {
      throw new Error(
        `Invalid data source type id '${String(registration.id)}'.`,
      )
    }
    const label = registration.label?.trim()
    if (!label) {
      throw new Error(`Data source type '${id}' requires a label.`)
    }
    if (
      registration.description !== undefined &&
      !registration.description.trim()
    ) {
      throw new Error(
        `Data source type '${id}' has an empty description.`,
      )
    }
    if (
      registration.order !== undefined &&
      !Number.isFinite(registration.order)
    ) {
      throw new Error(`Data source type '${id}' has an invalid order.`)
    }
    if (typeof registration.add !== 'function') {
      throw new Error(`Data source type '${id}' requires an add operation.`)
    }

    return {
      ...registration,
      id,
      label,
      description: registration.description?.trim(),
    }
  }
}
