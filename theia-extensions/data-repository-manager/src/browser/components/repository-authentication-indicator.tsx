// Copyright (C) 2026 SZTAKI. SPDX-License-Identifier: Apache-2.0

import * as React from 'react'
import AccountCircleOutlinedIcon from '@mui/icons-material/AccountCircleOutlined'
import PersonOffOutlinedIcon from '@mui/icons-material/PersonOffOutlined'
import HelpOutlineIcon from '@mui/icons-material/HelpOutline'
import { nls } from '@theia/core/lib/common/nls'
import type { DataRepositoryConfig } from '../types'
import type { RepositoryAuthenticationResult } from '../repository-provider-registry'
import type { RepositoryProviderService } from '../repository-provider-service'
import '../styles/repository-authentication-indicator.css'

interface Props {
  repository: DataRepositoryConfig
  providerService?: RepositoryProviderService
}

type Status = 'checking' | 'signed-in' | 'signed-out' | 'unavailable'

export const RepositoryAuthenticationIndicator: React.FC<Props> = ({ repository, providerService }) => {
  const provider = providerService?.getProviderForRepository(repository)
  const missingApiKey = !!provider && (provider.connection?.authentication ?? 'apiKey') === 'apiKey' &&
    !repository.apiKey?.trim()
  const enabled = provider?.connection?.authentication === 'provider' &&
    !!provider.operations.authenticationStatus
  const [status, setStatus] = React.useState<Status>('checking')
  const [authenticating, setAuthenticating] = React.useState(false)
  const [signInError, setSignInError] = React.useState<string>()

  React.useEffect(() => {
    if (!enabled || !providerService) return
    let disposed = false
    let busy = false
    let expiresAt: number | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    setStatus('checking')
    const refresh = async () => {
      if (disposed || busy) return
      busy = true
      clearTimeout(timer)
      if (expiresAt !== undefined && expiresAt <= Date.now()) setStatus('checking')
      try {
        // The provider refreshes an expired access token when its session is still usable.
        // Only status information crosses this boundary, never the access token itself.
        const result = await providerService.executeForRepository<
          { repository: DataRepositoryConfig }, RepositoryAuthenticationResult
        >(repository, 'authenticationStatus', { repository })
        if (disposed) return
        expiresAt = result?.expirationDate ? Date.parse(result.expirationDate) : undefined
        const active = result?.authenticated === true &&
          (expiresAt === undefined || (Number.isFinite(expiresAt) && expiresAt > Date.now()))
        if (active) setSignInError(undefined)
        setStatus(active ? 'signed-in' : 'signed-out')
      } catch {
        if (!disposed) setStatus('unavailable')
      } finally {
        busy = false
        if (!disposed) {
          const delay = expiresAt !== undefined && Number.isFinite(expiresAt) && expiresAt > Date.now()
            ? Math.max(1000, Math.min(30000, expiresAt - Date.now())) : 30000
          timer = setTimeout(() => void refresh(), delay)
        }
      }
    }
    void refresh()
    const onFocus = () => void refresh()
    window.addEventListener('focus', onFocus)
    return () => {
      disposed = true
      clearTimeout(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [repository, providerService, enabled])

  if (missingApiKey) {
    const label = nls.localize('rockit/dataRepository/apiTokenMissing',
      'No API token for {0}. Edit this repository to add one.', repository.title)
    return <span className="repository-authentication-indicator repository-authentication-indicator--signed-out"
      role="img" aria-label={label} title={label}><PersonOffOutlinedIcon /></span>
  }
  if (!enabled) return null
  const name = provider?.displayName || repository.title
  const label = authenticating
    ? nls.localize('rockit/dataRepository/authSigningIn', 'Signing in to {0}…', name)
    : signInError
      ? nls.localize('rockit/dataRepository/authSignInFailed', 'Could not sign in to {0}: {1}', name, signInError)
      : status === 'signed-in'
    ? nls.localize('rockit/dataRepository/authSignedIn', 'Signed in to {0}. The access token is valid.', name)
    : status === 'signed-out'
      ? nls.localize('rockit/dataRepository/authSignedOut', 'Signed out of {0}. Click to sign in.', name)
      : status === 'unavailable'
        ? nls.localize('rockit/dataRepository/authStatusUnavailable', 'Could not check the sign-in status for {0}. Click to sign in.', name)
        : nls.localize('rockit/dataRepository/authStatusChecking', 'Checking the sign-in status for {0}…', name)
  const className = `repository-authentication-indicator repository-authentication-indicator--${status}`
  const icon = status === 'signed-in' ? <AccountCircleOutlinedIcon />
    : status === 'signed-out' ? <PersonOffOutlinedIcon /> : <HelpOutlineIcon />
  if (status === 'signed-in' || status === 'checking') {
    return <span className={className} role="img" aria-label={label} title={label}>{icon}</span>
  }
  const signIn = async (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    if (authenticating || !providerService) return
    setAuthenticating(true)
    setSignInError(undefined)
    try {
      const result = await providerService.executeForRepository<
        { repository: DataRepositoryConfig }, RepositoryAuthenticationResult
      >(repository, 'authenticate', { repository })
      if (result?.authenticated !== true) throw new Error('Sign-in did not complete.')
      setStatus('signed-in')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!/cancelled/i.test(message)) setSignInError(message)
      setStatus('signed-out')
    } finally {
      setAuthenticating(false)
    }
  }
  return <button type="button" className={className} aria-label={label} title={label}
    disabled={authenticating} onClick={event => void signIn(event)}>{icon}</button>
}
