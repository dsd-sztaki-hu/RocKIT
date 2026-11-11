// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const { TextDecoder, TextEncoder } = require('node:util')

global.TextEncoder ??= TextEncoder
global.TextDecoder ??= TextDecoder
