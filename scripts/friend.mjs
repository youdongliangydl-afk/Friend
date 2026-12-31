#!/usr/bin/env node
import { register } from 'tsx/esm/api';

// Never resolve Friend imports through the caller's project tsconfig.
register({ tsconfig: false });
const { runCli } = await import('../src/cli/index.ts');
process.exitCode = await runCli(process.argv.slice(2));
