// Copyright (C) 2026 SZTAKI. SPDX-License-Identifier: Apache-2.0

import 'reflect-metadata'
import * as React from 'react'
import { act } from 'react'
import { createRoot, Root } from 'react-dom/client'
import { RepositoryAuthenticationIndicator } from './repository-authentication-indicator'

;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

const repository = { id: 'a', title: 'My ROHub', baseUrl: 'https://www.rohub.org', providerId: 'rohub' }
const provider = { displayName: 'ROHub', connection: { authentication: 'provider' },
  operations: { authenticationStatus: 'rockit.rohub.authenticationStatus', authenticate: 'rockit.rohub.authenticate' } }
let root: Root
let container: HTMLDivElement

beforeEach(() => {
  jest.useFakeTimers()
  container = document.createElement('div')
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  jest.useRealTimers()
})

const render = async (executeForRepository: jest.Mock, registeredProvider: unknown = provider) => {
  const service = { getProviderForRepository: () => registeredProvider, executeForRepository }
  await act(async () => root.render(React.createElement(RepositoryAuthenticationIndicator, {
    repository, providerService: service as any,
  })))
  return container.querySelector('.repository-authentication-indicator') as HTMLElement
}

it('shows a green check and explanatory tooltip for a usable access token', async () => {
  const execute = jest.fn().mockResolvedValue({ authenticated: true,
    expirationDate: new Date(Date.now() + 60000).toISOString() })
  const indicator = await render(execute)
  expect(indicator.className).toContain('--signed-in')
  expect(indicator.title).toBe('Signed in to ROHub. The access token is valid.')
  expect(indicator.getAttribute('aria-label')).toBe(indicator.title)
  expect(indicator.hasAttribute('tabindex')).toBe(false)
  expect(execute).toHaveBeenCalledWith(repository, 'authenticationStatus', { repository })
})

it('shows a red cross and sign-in instructions for a logged-out account', async () => {
  const indicator = await render(jest.fn().mockResolvedValue({ authenticated: false }))
  expect(indicator.className).toContain('--signed-out')
  expect(indicator.title).toContain('Click to sign in.')
  expect(indicator.tagName).toBe('BUTTON')
})

it('opens provider sign-in directly without saving the repository', async () => {
  const execute = jest.fn()
    .mockResolvedValueOnce({ authenticated: false })
    .mockResolvedValueOnce({ authenticated: true })
  const indicator = await render(execute)
  await act(async () => indicator.dispatchEvent(new MouseEvent('click', { bubbles: true })))
  expect(execute).toHaveBeenNthCalledWith(2, repository, 'authenticate', { repository })
  expect(container.querySelector('.repository-authentication-indicator')?.className).toContain('--signed-in')
})

it.each([true, false])('rechecks at token expiration and respects the refreshed session (%s)', async authenticated => {
  const execute = jest.fn()
    .mockResolvedValueOnce({ authenticated: true, expirationDate: new Date(Date.now() + 1000).toISOString() })
    .mockResolvedValueOnce({ authenticated, expirationDate: new Date(Date.now() + 60000).toISOString() })
  await render(execute)
  await act(async () => jest.advanceTimersByTime(1000))
  expect(execute).toHaveBeenCalledTimes(2)
  expect(container.querySelector('.repository-authentication-indicator')?.className)
    .toContain(authenticated ? '--signed-in' : '--signed-out')
})

it('does not show green for a token reported as already expired', async () => {
  const indicator = await render(jest.fn().mockResolvedValue({ authenticated: true,
    expirationDate: new Date(Date.now() - 1000).toISOString() }))
  expect(indicator.className).toContain('--signed-out')
})

it('distinguishes a failed status check from a logged-out account and retries on focus', async () => {
  const execute = jest.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ authenticated: true })
  const indicator = await render(execute)
  expect(indicator.className).toContain('--unavailable')
  expect(indicator.title).toContain('Could not check')
  await act(async () => window.dispatchEvent(new Event('focus')))
  expect(container.querySelector('.repository-authentication-indicator')?.className).toContain('--signed-in')
})

it('does not request token status for API-key repositories', async () => {
  const execute = jest.fn()
  const indicator = await render(execute, { ...provider, connection: { authentication: 'apiKey' } })
  expect(indicator.className).toContain('--signed-out')
  expect(indicator.title).toBe('No API token for My ROHub. Edit this repository to add one.')
  expect(indicator.tagName).toBe('SPAN')
  expect(execute).not.toHaveBeenCalled()
})

it('does not show an unauthorized icon once an API key is configured', async () => {
  const service = { getProviderForRepository: () => ({ ...provider, connection: { authentication: 'apiKey' } }),
    executeForRepository: jest.fn() }
  await act(async () => root.render(React.createElement(RepositoryAuthenticationIndicator, {
    repository: { ...repository, apiKey: 'secret' }, providerService: service as any,
  })))
  expect(container.querySelector('.repository-authentication-indicator')).toBeNull()
  expect(service.executeForRepository).not.toHaveBeenCalled()
})

it('shows each configured account’s own status', async () => {
  const service = { getProviderForRepository: () => provider,
    executeForRepository: jest.fn(async repo => ({ authenticated: repo.id === 'a' })) }
  await act(async () => root.render(React.createElement(React.Fragment, null,
    ...['a', 'b'].map(id => React.createElement(RepositoryAuthenticationIndicator, {
      key: id, repository: { ...repository, id }, providerService: service as any,
    })),
  )))
  const indicators = container.querySelectorAll('.repository-authentication-indicator')
  expect(indicators[0].className).toContain('--signed-in')
  expect(indicators[1].className).toContain('--signed-out')
})
