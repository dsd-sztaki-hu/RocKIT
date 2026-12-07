// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import 'reflect-metadata'
import { act } from 'react'
import { RepositoryCredentialsDialog } from './repository-credentials-dialog'

;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

describe('RepositoryCredentialsDialog', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('renders native username and password fields and preserves the password value', () => {
    const dialog = new RepositoryCredentialsDialog({
      kind: 'credentials',
      title: 'Sign in to Test Repository',
      description: 'Enter your repository credentials.',
      fields: [
        { id: 'username', label: 'Username', type: 'text', required: true },
        { id: 'password', label: 'Password', type: 'password', required: true },
      ],
    }) as any

    act(() => dialog.render())
    const inputs = dialog.contentNode.querySelectorAll('input')
    expect(inputs).toHaveLength(2)
    expect(inputs[0].type).toBe('text')
    expect(inputs[1].type).toBe('password')
    expect(dialog.contentNode.textContent).toContain('Enter your repository credentials.')

    act(() => {
      dialog.setValue('username', '  ada  ')
      dialog.setValue('password', ' password with spaces ')
    })
    expect(dialog.value).toEqual({
      username: 'ada',
      password: ' password with spaces ',
    })

    act(() => dialog.reactRoot.unmount())
  })
})
