#!/usr/bin/env node
import os from 'node:os';
import { main, makeContext } from './lib/app.mjs';
import { realSystem } from './lib/system.mjs';

if (+process.versions.node.split('.')[0] < 18) {
  console.error('TwinSetup needs Node.js 18 or newer.');
  process.exit(1);
}
const sys = realSystem();
let ctx;
try {
  ctx = makeContext({ home: os.homedir() });
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
process.exitCode = await main(process.argv.slice(2), ctx, sys);
