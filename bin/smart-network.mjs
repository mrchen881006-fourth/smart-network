#!/usr/bin/env node
/**
 * Executable entry point for the standalone smart-network CLI.
 * All logic lives in ../cli.js so it can be tested in-process as well.
 */
import { runCli } from '../cli.js'

try {
  process.exitCode = await runCli(process.argv.slice(2))
} catch (error) {
  process.stderr.write(`错误 [E_INTERNAL]：${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
