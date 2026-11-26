// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { AbstractDialog, Message } from '@theia/core/lib/browser'
import { nls } from '@theia/core/lib/common/nls'
import * as React from 'react'
import { createRoot, Root } from 'react-dom/client'
import {
  RepositoryCredentialPrompt,
  RepositoryCredentialPromptField,
  localizeRepositoryText,
} from '../repository-provider-registry'
import '../styles/repository-credentials-dialog.css'

export class RepositoryCredentialsDialog extends AbstractDialog<
  Record<string, string> | undefined
> {
  protected reactRoot: Root | undefined
  protected readonly values: Record<string, string>

  constructor(protected readonly prompt: RepositoryCredentialPrompt) {
    super({ title: localizeRepositoryText(prompt.title) ?? '' })
    this.validatePrompt(prompt)
    this.values = Object.fromEntries(prompt.fields.map(field => [field.id, '']))
    this.contentNode.style.width = '480px'
    this.contentNode.style.maxWidth = '90vw'
    this.contentNode.style.padding = '0'
    this.appendCloseButton(nls.localize('rockit/common/cancel', 'Cancel'))
    this.appendAcceptButton(
      localizeRepositoryText(prompt.acceptLabel) ?? nls.localize('rockit/dataRepository/signIn', 'Sign in'),
    )
  }

  get value(): Record<string, string> | undefined {
    if (!this.isValid(undefined)) return undefined
    return Object.fromEntries(this.prompt.fields.map(field => [
      field.id,
      field.type === 'password' ? this.values[field.id] : this.values[field.id].trim(),
    ]))
  }

  protected isValid(_value: Record<string, string> | undefined): boolean {
    return this.prompt.fields.every(field =>
      !field.required || Boolean(this.values[field.id]?.trim()),
    )
  }

  protected render(): void {
    if (!this.reactRoot) this.reactRoot = createRoot(this.contentNode)
    this.reactRoot.render(
      <div className='repository-credentials'>
        {this.prompt.description
          ? <p className='repository-credentials__description'>{localizeRepositoryText(this.prompt.description)}</p>
          : undefined}
        <div className='repository-credentials__form'>
          {this.prompt.fields.map((field, index) => this.renderField(field, index))}
        </div>
      </div>,
    )
  }

  protected renderField(field: RepositoryCredentialPromptField, index: number): React.ReactNode {
    return <label className='repository-credentials__field' key={field.id}>
      <span className='repository-credentials__label'>
        {localizeRepositoryText(field.label)}{field.required
          ? <span className='repository-credentials__required'> *</span>
          : undefined}
      </span>
      <input
        className='theia-input repository-credentials__input'
        type={field.type}
        value={this.values[field.id]}
        placeholder={localizeRepositoryText(field.placeholder)}
        autoFocus={index === 0}
        autoComplete={field.type === 'password' ? 'current-password' : 'username'}
        onChange={event => this.setValue(field.id, event.target.value)}
      />
      {field.description
        ? <span className='repository-credentials__hint'>{localizeRepositoryText(field.description)}</span>
        : undefined}
    </label>
  }

  protected setValue(field: string, value: string): void {
    this.values[field] = value
    this.render()
    this.update()
  }

  protected validatePrompt(prompt: RepositoryCredentialPrompt): void {
    if (prompt.kind !== 'credentials' || !localizeRepositoryText(prompt.title)?.trim() ||
        !Array.isArray(prompt.fields) || !prompt.fields.length) {
      throw new Error('The repository credentials form descriptor is invalid.')
    }
    const ids = new Set<string>()
    for (const field of prompt.fields) {
      if (!/^[a-zA-Z][a-zA-Z0-9_.-]*$/.test(field.id) || ids.has(field.id) ||
          !localizeRepositoryText(field.label)?.trim() || !['text', 'password'].includes(field.type)) {
        throw new Error(`Invalid repository credential field '${String(field.id)}'.`)
      }
      ids.add(field.id)
    }
  }

  protected onAfterAttach(msg: Message): void {
    super.onAfterAttach(msg)
    this.render()
  }

  protected onBeforeDetach(msg: Message): void {
    this.reactRoot?.unmount()
    this.reactRoot = undefined
    super.onBeforeDetach(msg)
  }
}
