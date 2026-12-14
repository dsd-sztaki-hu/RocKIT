#!/usr/bin/env node

const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const projectRoot = path.resolve(__dirname, '..')
const electronPackagePath = require.resolve('electron/package.json', {
  paths: [projectRoot],
})
const electronPackageRoot = path.dirname(electronPackagePath)
const electronPackage = require(electronPackagePath)
const nodeGypPackageRoot = path.dirname(
  require.resolve('node-gyp/package.json', {
    paths: [projectRoot],
  }),
)
// Ripgrep 1.18+ ships its executable in a platform-specific optional package.
const ripgrepExecutable = process.platform === 'win32' ? 'rg.exe' : 'rg'
const ripgrepPlatformPackage = `@vscode/ripgrep-${process.platform}-${process.arch}`
const ripgrepBinaryPath = require.resolve(`${ripgrepPlatformPackage}/bin/${ripgrepExecutable}`, {
  paths: [projectRoot],
})
const stagedRipgrepBinaryPath = path.join(
  projectRoot,
  'electron-app',
  'lib',
  'backend',
  'native',
  ripgrepExecutable,
)

const getPlatformExecutable = (platform) => {
  switch (platform) {
    case 'darwin':
    case 'mas':
      return 'Electron.app/Contents/MacOS/Electron'
    case 'freebsd':
    case 'openbsd':
    case 'linux':
      return 'electron'
    case 'win32':
      return 'electron.exe'
    default:
      throw new Error(`Electron builds are not available for platform: ${platform}`)
  }
}

const platform = process.env.npm_config_platform || process.platform
const executable = getPlatformExecutable(platform)
const distPath = path.join(electronPackageRoot, 'dist')

const hasExpectedRuntime = () => {
  try {
    const installedVersion = fs
      .readFileSync(path.join(distPath, 'version'), 'utf8')
      .trim()
      .replace(/^v/, '')
    const installedExecutable = fs
      .readFileSync(path.join(electronPackageRoot, 'path.txt'), 'utf8')
      .trim()

    return (
      installedVersion === electronPackage.version &&
      installedExecutable === executable &&
      fs.existsSync(path.join(distPath, executable))
    )
  } catch {
    return false
  }
}

const ensureElectronRuntime = () => {
  if (hasExpectedRuntime()) {
    return
  }

  console.log(
    `Electron ${electronPackage.version} runtime is missing or incomplete; installing it now...`,
  )

  const installResult = spawnSync(
    process.execPath,
    [path.join(electronPackageRoot, 'install.js')],
    {
      cwd: electronPackageRoot,
      env: process.env,
      stdio: 'inherit',
    },
  )

  if (installResult.error) {
    throw new Error(
      `Failed to run the Electron installer: ${installResult.error.message}`,
    )
  }

  if (installResult.status !== 0 || !hasExpectedRuntime()) {
    throw new Error(
      'Electron runtime installation did not complete. Check network access and ensure ELECTRON_SKIP_BINARY_DOWNLOAD is not set.',
    )
  }

  console.log(`Electron ${electronPackage.version} runtime is ready.`)
}

const hasRipgrepBinary = () => {
  try {
    const stats = fs.statSync(ripgrepBinaryPath)
    return stats.isFile() && stats.size > 0
  } catch {
    return false
  }
}

const ensureRipgrepBinary = () => {
  if (hasRipgrepBinary()) {
    return
  }

  throw new Error(
    `Ripgrep executable is missing from ${ripgrepPlatformPackage}. Re-run yarn install with optional dependencies enabled.`,
  )
}

const stageRipgrepBinary = () => {
  fs.mkdirSync(path.dirname(stagedRipgrepBinaryPath), { recursive: true })
  fs.copyFileSync(ripgrepBinaryPath, stagedRipgrepBinaryPath)
  if (process.platform !== 'win32') {
    fs.chmodSync(stagedRipgrepBinaryPath, 0o755)
  }
}

// These addons use Node-API, so a build for the current Node runtime is also
// compatible with Electron. Check each binary rather than Theia's rebuild cache:
// Yarn can replace a package without removing the .browser_modules cache marker.
const nativeAddons = [
  { name: '@theia/ffmpeg', binary: 'ffmpeg.node', exportName: 'codecs' },
  { name: 'native-keymap', binary: 'keymapping.node', exportName: 'getKeyMap' },
  { name: 'drivelist', binary: 'drivelist.node', exportName: 'list', napiVersion: 8 },
  { name: 'keytar', binary: 'keytar.node', exportName: 'getPassword', napiVersion: 3 },
]

const ensureNativeAddon = ({ name, binary, exportName, napiVersion }) => {
  const packageRoot = path.dirname(
    require.resolve(`${name}/package.json`, { paths: [projectRoot] }),
  )
  const bindingPath = path.join(packageRoot, 'build', 'Release', binary)
  const canLoad = () => {
    try {
      // Some public entry points load lazily and swallow binding errors.
      // Loading the binary directly detects missing and incompatible addons.
      return typeof require(bindingPath)[exportName] === 'function'
    } catch {
      return false
    }
  }

  if (canLoad()) {
    return
  }

  console.log(`${name} native helper is missing or incompatible; rebuilding it now...`)
  const args = [path.join(nodeGypPackageRoot, 'bin', 'node-gyp.js'), 'rebuild']
  if (napiVersion !== undefined) {
    args.push(`--napi_build_version=${napiVersion}`)
  }
  const rebuildResult = spawnSync(process.execPath, args, {
    cwd: packageRoot,
    env: process.env,
    stdio: 'inherit',
  })

  if (rebuildResult.error) {
    throw new Error(`Failed to run node-gyp for ${name}: ${rebuildResult.error.message}`)
  }

  if (rebuildResult.status !== 0 || !canLoad()) {
    throw new Error(`${name} native helper could not be built. Check the native build prerequisites for your platform.`)
  }

  console.log(`${name} native helper is ready.`)
}

try {
  ensureRipgrepBinary()
  stageRipgrepBinary()
  ensureElectronRuntime()
  nativeAddons.forEach(ensureNativeAddon)
} catch (error) {
  console.error(error.message)
  process.exit(1)
}
