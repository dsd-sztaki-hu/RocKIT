// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const fs = require('node:fs')
const path = require('node:path')

const source = path.join(__dirname, '..', 'src', 'browser', 'app-state-panel-widget.css')
const targetDir = path.join(__dirname, '..', 'lib', 'browser')
const target = path.join(targetDir, 'app-state-panel-widget.css')

fs.mkdirSync(targetDir, { recursive: true })
fs.copyFileSync(source, target)

const stateStylesDir = path.join(targetDir, 'state')
fs.mkdirSync(stateStylesDir, { recursive: true })
fs.copyFileSync(
  path.join(__dirname, '..', 'src', 'browser', 'state', 'ro-crate-dialog.css'),
  path.join(stateStylesDir, 'ro-crate-dialog.css'),
)
fs.copyFileSync(
  path.join(__dirname, '..', 'src', 'browser', 'state', 'ro-crate-duplicate-ids.css'),
  path.join(stateStylesDir, 'ro-crate-duplicate-ids.css'),
)
