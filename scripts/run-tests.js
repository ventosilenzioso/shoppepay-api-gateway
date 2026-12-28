#!/usr/bin/env node
'use strict';

/**
 * Test runner: `npm test`
 *
 * Runs each tests/*.test.js file in its own process, one after another. Files
 * are deliberately not run in parallel because they share one PostgreSQL test
 * database (TEST_DATABASE_URL) and a local mock upstream; sequential execution
 * keeps connection counts low and failures easy to read.
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const testsDir = path.join(__dirname, '..', 'tests');
const files = fs
  .readdirSync(testsDir)
  .filter((file) => file.endsWith('.test.js'))
  .sort();

if (files.length === 0) {
  console.error('No test files found in', testsDir);
  process.exit(1);
}

let failed = 0;
for (const file of files) {
  process.stdout.write(`\n=== ${file} ===\n`);
  const result = spawnSync(process.execPath, ['--test', path.join(testsDir, file)], {
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    failed = result.status || 1;
  }
}

if (failed !== 0) {
  console.error('\nSome tests failed.');
  process.exit(failed);
}
console.log(`\nAll ${files.length} test files passed.`);
