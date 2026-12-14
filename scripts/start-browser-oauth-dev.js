#!/usr/bin/env node

/** Local HTTPS entry point for the browser app's Google Drive OAuth flow. */
const { spawn, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const https = require('node:https')
const os = require('node:os')
const path = require('node:path')
const httpProxy = require('http-proxy')
const AppSetup = require('./app-setup')

const PUBLIC_PORT = 3000
const BACKEND_PORT = 3002

function certificateFiles() {
  const directory = path.join(os.homedir(), '.rockit', 'dev-certs')
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const key = path.join(directory, 'localhost-key.pem')
  const cert = path.join(directory, 'localhost.pem')
  const valid = fs.existsSync(key) && fs.existsSync(cert) &&
    spawnSync('openssl', ['x509', '-checkend', '604800', '-noout', '-in', cert], { stdio: 'ignore' }).status === 0
  if (!valid) {
    const result = spawnSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '365',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
      '-keyout', key, '-out', cert,
    ], { encoding: 'utf8' })
    if (result.status !== 0) {
      throw new Error(`Could not create the local HTTPS certificate: ${result.stderr.trim()}`)
    }
  }
  fs.chmodSync(key, 0o600)
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert), certPath: cert }
}

async function main() {
  const appSetup = new AppSetup()
  const redirectUri = new URL(appSetup.getEnv().ROCKIT_GOOGLE_OAUTH_WEB_REDIRECT_URI)
  if (redirectUri.origin !== `https://localhost:${PUBLIC_PORT}`) {
    throw new Error(`ROCKIT_GOOGLE_OAUTH_WEB_REDIRECT_URI must use https://localhost:${PUBLIC_PORT} for this local launcher.`)
  }
  const callbackPort = Number(appSetup.getEnv().ROCKIT_GOOGLE_OAUTH_WEB_CALLBACK_PORT)
  if (!Number.isInteger(callbackPort) || callbackPort < 1 || callbackPort > 65535 || callbackPort === BACKEND_PORT || callbackPort === PUBLIC_PORT) {
    throw new Error('ROCKIT_GOOGLE_OAUTH_WEB_CALLBACK_PORT must be a free port other than 3000 or 3002.')
  }
  const callbackPath = redirectUri.pathname
  const startPath = `${callbackPath.slice(0, callbackPath.lastIndexOf('/'))}/start/`
  const targetFor = requestUrl => {
    const pathname = new URL(requestUrl, redirectUri).pathname
    return `http://127.0.0.1:${pathname === callbackPath || pathname.startsWith(startPath) ? callbackPort : BACKEND_PORT}`
  }
  const { key, cert, certPath } = certificateFiles()
  const proxy = httpProxy.createProxyServer({ xfwd: true, ws: true })
  const server = https.createServer({ key, cert }, (request, response) => {
    proxy.web(request, response, { target: targetFor(request.url) }, error => {
      if (!response.headersSent) response.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
      response.end(`Local browser backend is unavailable: ${error.message}`)
    })
  })
  server.on('upgrade', (request, socket, head) => {
    proxy.ws(request, socket, head, { target: targetFor(request.url) }, () => socket.destroy())
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(PUBLIC_PORT, '127.0.0.1', resolve)
  })

  appSetup.initializeFileSystem()
  await appSetup.cleanOrphanedApiKeys()
  const command = process.platform === 'win32' ? 'yarn.cmd' : 'yarn'
  const backend = spawn(command, [
    'workspace', 'browser-app', 'start',
    '--plugins=local-dir:../plugins', `--port=${BACKEND_PORT}`,
  ], { env: appSetup.getEnv(), stdio: 'inherit' })
  backend.on('error', error => {
    console.error('Could not launch the browser backend:', error)
    server.close()
    process.exitCode = 1
  })
  backend.on('exit', code => {
    server.close()
    process.exitCode = code ?? 1
  })
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => backend.kill(signal))
  }
  console.log(`RocKIT HTTPS entry: https://localhost:${PUBLIC_PORT}/`)
  console.log(`Local certificate: ${certPath}`)
}

if (require.main === module) {
  main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}

module.exports = { main }
