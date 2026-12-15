#!/usr/bin/env node

/**
 * Prints the version the release workflow should publish for HEAD.
 *
 *   - HEAD already has a vX.Y.Z tag      -> that version (safe to re-run)
 *   - package.json is ahead of every tag -> package.json version
 *     (first release, or a major version raised by hand)
 *   - otherwise                          -> latest tag with minor + 1
 *
 * Needs the full tag history (actions/checkout with fetch-depth: 0).
 */

import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';

const git = (...args) => execFileSync('git', args, { encoding: 'utf-8' });

const parse = (text) => {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text.trim());
  return match ? match.slice(1).map(Number) : null;
};
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const latest = (tags) => tags.split('\n').map(parse).filter(Boolean).sort(compare).at(-1);

const pkgUrl = new URL('../apps/desktop/package.json', import.meta.url);
const pkgVersion = parse(JSON.parse(readFileSync(pkgUrl, 'utf-8')).version);
if (!pkgVersion) throw new Error('apps/desktop/package.json version must be X.Y.Z');

const headTag = latest(git('tag', '--points-at', 'HEAD'));
const lastTag = latest(git('tag', '--list', 'v*'));

let next;
if (headTag) next = headTag;
else if (!lastTag || compare(pkgVersion, lastTag) > 0) next = pkgVersion;
else next = [lastTag[0], lastTag[1] + 1, 0];

console.log(next.join('.'));
