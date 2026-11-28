#!/usr/bin/env node

// electron-builder 26.4.0 builds app.asar through
// @electron/asar's createPackageFromStreams. In @electron/asar 3.4.1
// that path resolves as soon as the output stream's end() is CALLED,
// not when the archive bytes are flushed: with RocKIT's ~1.12 GB archive
// the promise settled while roughly 150 MB were still buffered, so an
// unguarded packaging run reported success over a truncated app.asar
// (header required ~1.12 GB, actual ~0.97 GB). The first patch below
// makes disk.streamFilesystem await the stream's finish event, so the
// archive is complete when packaging reports success.
//
// The other two patches keep the same write path fast enough for
// release runs without changing a single archive byte:
//   - asar.js consumed its 160k-entry stream queue with shift(),
//     a quadratic memmove that alone costs seconds at RocKIT's size;
//     an index cursor walks the same queue in order.
//   - app-builder-lib's asarUtil re-normalized the whole unpacked
//     directory set for every file and every parent directory; the
//     normalization is hoisted out of the per-file loop.
// Both were verified byte-equivalent on the release-sized package.
//
// Every patch matches exact source anchors and exact dependency
// versions, and fails closed: a dependency upgrade that changes either
// must fail the build here instead of silently returning to the
// truncated-archive behavior. Keep this until @electron/asar waits for
// the output stream upstream (and electron-builder picks it up).
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')

const EXPECTED_VERSIONS = {
  '@electron/asar': '3.4.1',
  'app-builder-lib': '26.4.0',
}

// disk.js: streamFilesystem must not settle before the bytes are on
// disk. The anchor includes the following function declaration so the
// sibling `return out.end()` in writeFileListToStream (a path
// electron-builder does not use) cannot match by accident.
const diskFlushAnchor = '    return out.end();\n}\nfunction readArchiveHeaderSync'
const diskFlushReplacement = `    // RocKIT safeguard: resolve only after the archive is fully flushed.
    await new Promise((resolve, reject) => {
        out.once("finish", resolve);
        out.once("error", reject);
        out.end();
    });
    return out;
}
function readArchiveHeaderSync`

// asar.js: createPackageFromStreams walks its queue with shift(), which
// is O(queue length) per file. Replace it with an index cursor that
// visits the same entries in the same order.
const queueDeclaration = '    const streamQueue = streams.slice();'
const queueCursor = '    let streamIndex = 0;'
const queueShift = 'streamQueue.shift()'
const queueIndexed = 'streamQueue[streamIndex++]'
const queueShiftCount = 2

// asarUtil.js: hoist the unpacked-path normalization out of the
// per-file loop. The hoisted isChildDirectory decides exactly what the
// per-file closure decided: a path is unpacked when it, or any of its
// ancestors, is in the normalized unpacked set.
const lookupAnchor =
  '        const results = [];\n        const resultsPaths = new Set();'
const lookupReplacement = `        // RocKIT safeguard: normalize the immutable unpacked set once
        // and test the exact same ancestor prefixes as before.
        const normalizedUnpacked = new Set(Array.from(unpackedPaths, p => path.normalize(p)));
        const isChildDirectory = fileOrDirPath => {
            const normalized = path.normalize(fileOrDirPath);
            if (normalizedUnpacked.has(normalized)) return true;
            for (let next = normalized.indexOf(path.sep); next !== -1; next = normalized.indexOf(path.sep, next + 1)) {
                if (normalizedUnpacked.has(normalized.slice(0, next))) return true;
            }
            return false;
        };
        const results = [];
        const resultsPaths = new Set();`
// The per-file copies of the hoisted declarations are removed...
const lookupPerFile =
  '                const paths = Array.from(unpackedPaths).map(p => path.normalize(p));\n' +
  '                const isChildDirectory = (fileOrDirPath) => paths.includes(path.normalize(fileOrDirPath)) || paths.some(unpackedPath => path.normalize(fileOrDirPath).startsWith(unpackedPath + path.sep));\n'
// ...and processParentDirectories only consults isUnpacked for
// directories it is about to add, instead of building the entry first.
const lookupParentOriginal =
  '            const dir = {\n                type: "directory",\n                path: superDir,\n                unpacked: isUnpacked(superDir),\n            };\n            // add to results if not already present\n            if (!resultsPaths.has(dir.path)) {\n                results.push(dir);\n                resultsPaths.add(dir.path);\n            }'
const lookupParentReplacement =
  '            if (!resultsPaths.has(superDir)) {\n                const dir = {\n                    type: "directory",\n                    path: superDir,\n                    unpacked: isUnpacked(superDir),\n                };\n                results.push(dir);\n                resultsPaths.add(dir.path);\n            }'

/** Counts occurrences of `needle` in `source`. */
function countOccurrences(source, needle) {
  return source.split(needle).length - 1
}

/**
 * Applies the stream-flush patch to @electron/asar's disk.js source.
 * Pure string transformation: a no-op on already-patched sources, and
 * it throws when the pinned upstream code drifted.
 */
function applyDiskFlushPatch(source) {
  if (source.includes(diskFlushReplacement)) {
    return source
  }
  if (countOccurrences(source, diskFlushAnchor) !== 1) {
    throw new Error(
      '@electron/asar stream finalization changed; review the ASAR flush safeguard.',
    )
  }
  return source.replace(diskFlushAnchor, diskFlushReplacement)
}

/**
 * Applies the queue-cursor patch to @electron/asar's asar.js source.
 * Byte-equivalent archive output; a no-op on already-patched sources,
 * and it throws when the pinned upstream code drifted.
 */
function applyQueuePatch(source) {
  if (
    source.includes(queueCursor) &&
    countOccurrences(source, queueIndexed) === queueShiftCount &&
    !source.includes(queueShift)
  ) {
    return source
  }
  if (source.includes(queueCursor) || source.includes(queueIndexed)) {
    throw new Error(
      '@electron/asar stream queue changed; review the ASAR queue safeguard.',
    )
  }
  if (
    countOccurrences(source, queueDeclaration) !== 1 ||
    countOccurrences(source, queueShift) !== queueShiftCount
  ) {
    throw new Error(
      '@electron/asar stream queue changed; review the ASAR queue safeguard.',
    )
  }
  return source
    .replace(queueDeclaration, `${queueDeclaration}\n${queueCursor}`)
    .replaceAll(queueShift, queueIndexed)
}

/**
 * Applies the unpacked-lookup hoist to app-builder-lib's asarUtil.js
 * source. Byte-equivalent archive output; a no-op on already-patched
 * sources, and it throws when the pinned upstream code drifted.
 */
function applyLookupPatch(source) {
  const patched =
    source.includes(lookupReplacement) &&
    !source.includes(lookupPerFile) &&
    source.includes(lookupParentReplacement)
  if (patched) {
    return source
  }
  if (
    source.includes(lookupReplacement) ||
    !source.includes(lookupPerFile) ||
    source.includes(lookupParentReplacement)
  ) {
    throw new Error(
      'app-builder-lib ASAR unpacked lookup changed; review the ASAR lookup safeguard.',
    )
  }
  if (
    countOccurrences(source, lookupAnchor) !== 1 ||
    countOccurrences(source, lookupPerFile) !== 1 ||
    countOccurrences(source, lookupParentOriginal) !== 1
  ) {
    throw new Error(
      'app-builder-lib ASAR unpacked lookup changed; review the ASAR lookup safeguard.',
    )
  }
  return source
    .replace(lookupAnchor, lookupReplacement)
    .replace(lookupPerFile, '')
    .replace(lookupParentOriginal, lookupParentReplacement)
}

/**
 * Resolves the patch targets an electron-builder run from `root`
 * actually loads, and verifies the pinned dependency versions first:
 * a version drift must fail the build, not silently skip the safeguard
 * that keeps release archives complete.
 */
function resolveTargets(root) {
  const requireFromRoot = createRequire(path.join(root, 'package.json'))
  const targets = {}
  for (const packageName of Object.keys(EXPECTED_VERSIONS)) {
    const packageJsonPath = requireFromRoot.resolve(`${packageName}/package.json`)
    const resolvedRoot = path.dirname(packageJsonPath)
    const version = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')).version
    if (version !== EXPECTED_VERSIONS[packageName]) {
      throw new Error(
        `${packageName} ${version} is installed, but the ASAR safeguards are pinned to ${EXPECTED_VERSIONS[packageName]}; review and update scripts/harden-electron-asar.js (or drop it if upstream fixed the flush) before packaging.`,
      )
    }
    targets[packageName] = resolvedRoot
  }
  return {
    disk: path.join(targets['@electron/asar'], 'lib', 'disk.js'),
    asar: path.join(targets['@electron/asar'], 'lib', 'asar.js'),
    asarUtil: path.join(targets['app-builder-lib'], 'out', 'asar', 'asarUtil.js'),
  }
}

/**
 * Applies every safeguard to the installed dependencies of `root`.
 * Idempotent; returns which files were rewritten.
 */
function applySafeguards(root) {
  const targets = resolveTargets(root)
  const patches = [
    [targets.disk, applyDiskFlushPatch],
    [targets.asar, applyQueuePatch],
    [targets.asarUtil, applyLookupPatch],
  ]
  const rewritten = []
  for (const [file, apply] of patches) {
    const source = fs.readFileSync(file, 'utf8')
    const patched = apply(source)
    if (patched !== source) {
      fs.writeFileSync(file, patched)
      rewritten.push(path.relative(root, file))
    }
  }
  return rewritten
}

module.exports = {
  EXPECTED_VERSIONS,
  applyDiskFlushPatch,
  applyQueuePatch,
  applyLookupPatch,
  resolveTargets,
  applySafeguards,
  patches: {
    diskFlushAnchor,
    diskFlushReplacement,
    queueDeclaration,
    queueCursor,
    queueShift,
    queueIndexed,
    lookupAnchor,
    lookupReplacement,
    lookupPerFile,
    lookupParentOriginal,
    lookupParentReplacement,
  },
}

if (require.main === module) {
  // Optional project root, so tests and packaging probes can patch a
  // standalone install; defaults to this repository.
  const root = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.join(__dirname, '..')
  const rewritten = applySafeguards(root)
  if (rewritten.length > 0) {
    console.log(`ASAR safeguards applied to: ${rewritten.join(', ')}`)
  } else {
    console.log('ASAR safeguards already in place')
  }
}
