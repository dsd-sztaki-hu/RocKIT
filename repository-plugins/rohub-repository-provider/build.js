// Copyright (C) 2026 SZTAKI. SPDX-License-Identifier: Apache-2.0
require('esbuild').buildSync({
  entryPoints: [require('node:path').join(__dirname, 'extension.js')],
  outfile: require('node:path').join(__dirname, 'lib/extension.js'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['vscode'],
})
