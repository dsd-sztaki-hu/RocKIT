// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const assert = require('node:assert/strict')

const {
  FOLDER_MIME_TYPE,
  GoogleDriveApiClient,
  GoogleDriveApiError,
  mapErrorCode,
  parseRetryAfter,
} = require('../src/google-drive-api-client')

function createOAuthClient(token = 'access-token') {
  return { getAccessToken: jest.fn(async () => token) }
}

function response(status, value, options = {}) {
  const text =
    typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value)
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: options.statusText ?? '',
    headers: {
      get: (name) => options.headers?.[name.toLowerCase()] ?? null,
    },
    text: async () => text,
    arrayBuffer: async () =>
      options.bytes?.buffer.slice(
        options.bytes.byteOffset,
        options.bytes.byteOffset + options.bytes.byteLength,
      ) ?? new ArrayBuffer(0),
  }
}

describe('Google Drive API client', () => {
  test('authenticates requests without depending on VS Code or RocKIT UI services', async () => {
    const oauthClient = createOAuthClient()
    const request = jest.fn(async () => response(200, { id: 'file-1', name: 'data.csv' }))
    const client = new GoogleDriveApiClient(oauthClient, { fetch: request })

    assert.deepEqual(await client.getFile('file/1'), {
      id: 'file-1',
      name: 'data.csv',
    })
    const [requestUrl, options] = request.mock.calls[0]
    const url = new URL(requestUrl)
    assert.equal(url.pathname, '/drive/v3/files/file%2F1')
    assert.equal(url.searchParams.get('supportsAllDrives'), 'true')
    assert.match(url.searchParams.get('fields'), /^id,name,mimeType/)
    assert.equal(options.method, 'GET')
    assert.equal(options.headers.Authorization, 'Bearer access-token')
    assert.equal(oauthClient.getAccessToken.mock.calls.length, 1)

    const source = require('node:fs').readFileSync(
      require.resolve('../src/google-drive-api-client'),
      'utf8',
    )
    assert.doesNotMatch(source, /@theia|require\(['"]vscode['"]\)|nls\.localize/)
  })

  test('paginates children and safely escapes Drive query literals', async () => {
    const request = jest
      .fn()
      .mockResolvedValueOnce(
        response(200, {
          files: [{ id: 'first' }],
          nextPageToken: 'next-page',
        }),
      )
      .mockResolvedValueOnce(response(200, { files: [{ id: 'second' }] }))
    const client = new GoogleDriveApiClient(createOAuthClient(), { fetch: request })

    assert.deepEqual(await client.listChildren("parent'\\id"), [
      { id: 'first' },
      { id: 'second' },
    ])
    const first = new URL(request.mock.calls[0][0])
    const second = new URL(request.mock.calls[1][0])
    assert.equal(
      first.searchParams.get('q'),
      "'parent\\'\\\\id' in parents and trashed = false",
    )
    assert.equal(second.searchParams.get('pageToken'), 'next-page')
  })

  test('creates folders and uploads binary files through the appropriate endpoints', async () => {
    const request = jest
      .fn()
      .mockResolvedValueOnce(response(200, { id: 'folder-1' }))
      .mockResolvedValueOnce(response(200, { id: 'file-1' }))
    const client = new GoogleDriveApiClient(createOAuthClient(), {
      fetch: request,
      randomBytes: () => Buffer.from('fixed-boundary'),
    })

    await client.createFolder('parent-1', 'Results')
    await client.createFile(
      'folder-1',
      'data.csv',
      'text/csv',
      new TextEncoder().encode('a,b\n1,2\n'),
    )

    const folderOptions = request.mock.calls[0][1]
    assert.equal(new URL(request.mock.calls[0][0]).pathname, '/drive/v3/files')
    assert.deepEqual(JSON.parse(folderOptions.body), {
      name: 'Results',
      parents: ['parent-1'],
      mimeType: FOLDER_MIME_TYPE,
    })
    const uploadUrl = new URL(request.mock.calls[1][0])
    const uploadOptions = request.mock.calls[1][1]
    assert.equal(uploadUrl.pathname, '/upload/drive/v3/files')
    assert.equal(uploadUrl.searchParams.get('uploadType'), 'multipart')
    assert.match(uploadOptions.headers['Content-Type'], /^multipart\/related; boundary=/)
    const body = Buffer.from(uploadOptions.body).toString('utf8')
    assert.match(body, /"name":"data\.csv"/)
    assert.match(body, /Content-Type: text\/csv/)
    assert.match(body, /a,b\n1,2/)
  })

  test('downloads bytes and treats a missing delete target as already deleted', async () => {
    const bytes = new Uint8Array([0, 1, 2, 255])
    const request = jest
      .fn()
      .mockResolvedValueOnce(response(200, undefined, { bytes }))
      .mockResolvedValueOnce(response(200, undefined, { bytes }))
      .mockResolvedValueOnce(response(404, { error: { message: 'Not found' } }))
    const client = new GoogleDriveApiClient(createOAuthClient(), { fetch: request })

    assert.deepEqual(await client.downloadFile('file-1'), bytes)
    assert.deepEqual(await client.downloadRevision('file-1', 'revision/1'), bytes)
    const revisionUrl = new URL(request.mock.calls[1][0])
    assert.equal(revisionUrl.pathname, '/drive/v3/files/file-1/revisions/revision%2F1')
    assert.equal(revisionUrl.searchParams.get('alt'), 'media')
    assert.equal(revisionUrl.searchParams.get('acknowledgeAbuse'), 'true')
    await assert.doesNotReject(client.deleteFile('missing-file'))
    assert.equal(request.mock.calls[2][1].method, 'DELETE')
  })

  test('preserves Google error details while mapping to provider categories', async () => {
    const request = jest.fn(async () =>
      response(
        403,
        {
          error: {
            code: 403,
            status: 'PERMISSION_DENIED',
            message: 'The app is not authorized to update this file.',
            errors: [
              {
                domain: 'global',
                reason: 'appNotAuthorizedToFile',
                location: 'Authorization',
                locationType: 'header',
              },
            ],
          },
        },
        { statusText: 'Forbidden' },
      ),
    )
    const client = new GoogleDriveApiClient(createOAuthClient(), { fetch: request })

    let error
    try {
      await client.getFile('file-1')
    } catch (caught) {
      error = caught
    }
    assert.ok(error instanceof GoogleDriveApiError)
    assert.equal(error.code, 'permission-denied')
    assert.match(error.message, /HTTP 403.*not authorized/)
    assert.equal(error.details.httpStatus, 403)
    assert.equal(error.details.googleStatus, 'PERMISSION_DENIED')
    assert.deepEqual(error.details.googleReasons, ['appNotAuthorizedToFile'])
    assert.equal(error.details.googleErrors[0].location, 'Authorization')
    assert.match(error.details.responseBody, /appNotAuthorizedToFile/)
    assert.deepEqual(error.toProviderError('resolveResource'), {
      type: 'remote-storage-provider-error',
      code: 'permission-denied',
      message: error.message,
      providerId: 'google-drive',
      operation: 'resolveResource',
      retryable: false,
      details: error.details,
    })
  })

  test.each([
    [401, [], undefined, 'authentication-expired'],
    [403, ['userRateLimitExceeded'], undefined, 'rate-limited'],
    [403, ['storageQuotaExceeded'], undefined, 'quota-exceeded'],
    [404, [], undefined, 'not-found'],
    [409, [], undefined, 'already-exists'],
    [412, [], undefined, 'revision-mismatch'],
    [429, [], undefined, 'rate-limited'],
    [503, [], undefined, 'temporarily-unavailable'],
    [400, [], undefined, 'internal'],
  ])('maps HTTP %s and %j to %s', (status, reasons, googleStatus, expected) => {
    assert.equal(mapErrorCode(status, reasons, googleStatus), expected)
  })

  test('maps retry timing and offline transport errors', async () => {
    assert.equal(parseRetryAfter('2.5', 0), 2500)
    assert.equal(
      parseRetryAfter(
        'Thu, 12 Nov 2026 12:00:10 GMT',
        Date.parse('2026-11-12T12:00:00Z'),
      ),
      10_000,
    )
    const cause = Object.assign(new Error('getaddrinfo failed'), {
      cause: { code: 'ENOTFOUND' },
    })
    const client = new GoogleDriveApiClient(createOAuthClient(), {
      fetch: async () => {
        throw cause
      },
    })

    await assert.rejects(client.getFile('file-1'), (error) => {
      assert.equal(error.code, 'offline')
      assert.equal(error.retryable, true)
      assert.equal(error.details.method, 'GET')
      assert.match(error.details.url, /\/drive\/v3\/files\/file-1/)
      assert.equal(error.details.causeCode, 'ENOTFOUND')
      return true
    })
  })

  test('keeps authentication errors structured and rejects invalid success JSON', async () => {
    const authenticationClient = new GoogleDriveApiClient(
      {
        getAccessToken: async () => {
          throw Object.assign(new Error('Reconnect Google Drive.'), {
            code: 'authentication-expired',
          })
        },
      },
      { fetch: jest.fn() },
    )
    await assert.rejects(authenticationClient.getFile('file-1'), {
      code: 'authentication-expired',
      message: 'Reconnect Google Drive.',
    })

    const invalidJsonClient = new GoogleDriveApiClient(createOAuthClient(), {
      fetch: async () => response(200, '{invalid'),
    })
    await assert.rejects(invalidJsonClient.getFile('file-1'), {
      code: 'internal',
      retryable: false,
    })
  })
})
