#!/usr/bin/env node
import { buildFile } from '../../../cli/file.mjs'

process.exitCode = await buildFile(['--diagram', ...process.argv.slice(2)])
