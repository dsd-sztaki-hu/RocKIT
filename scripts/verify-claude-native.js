// Fail packaging when the Claude ACP adapter's native CLI is missing for the
// target platform. Yarn 1 installs optional platform packages for the host.
const fs = require('node:fs')
const path = require('node:path')

const platform = process.argv[2] || process.platform
const arch = process.argv[3] || process.arch
if (!['darwin', 'linux', 'win32'].includes(platform) || !['x64', 'arm64'].includes(arch)) {
  throw new Error(`Unsupported Claude target: ${platform}-${arch}`)
}
if (platform === 'linux' && process.platform !== 'linux') {
  throw new Error('Verify Linux packages on the target Linux host')
}

const workspaceRoot = path.resolve(__dirname, '..')
const sdkRoot = path.join(workspaceRoot, 'node_modules', '@anthropic-ai', 'claude-agent-sdk')
const sdk = JSON.parse(fs.readFileSync(path.join(sdkRoot, 'package.json'), 'utf8'))
const musl = platform === 'linux' && !process.report?.getReport()?.header?.glibcVersionRuntime
const variant = `@anthropic-ai/claude-agent-sdk-${platform}-${arch}${musl ? '-musl' : ''}`
const expectedVersion = sdk.optionalDependencies?.[variant]
if (!expectedVersion) throw new Error(`Claude SDK ${sdk.version} does not declare ${variant}`)

const variantRoot = path.join(workspaceRoot, 'node_modules', variant)
const manifestPath = path.join(variantRoot, 'package.json')
const binaryPath = path.join(variantRoot, platform === 'win32' ? 'claude.exe' : 'claude')
if (!fs.existsSync(manifestPath)) {
  throw new Error(`${variant}@${expectedVersion} is missing; install target-platform optional dependencies before packaging`)
}
const installedVersion = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).version
if (installedVersion !== expectedVersion) {
  throw new Error(`${variant} is ${installedVersion}; expected ${expectedVersion}`)
}
try {
  fs.accessSync(binaryPath, platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK)
  if (!fs.statSync(binaryPath).isFile()) throw new Error('not a file')
} catch {
  throw new Error(`Claude native executable is missing or not executable: ${binaryPath}`)
}
console.log(`Claude native executable ready: ${variant}@${installedVersion}`)
