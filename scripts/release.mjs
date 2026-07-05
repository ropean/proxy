#!/usr/bin/env node
// Generic npm release script — copy into any repo's scripts/ folder and reuse.
//
// Usage (from repo root):
//   node scripts/release.mjs                       — resume in-progress release, or no-op if done
//   node scripts/release.mjs patch|minor|major|prepatch|preminor|premajor|prerelease
//   node scripts/release.mjs 1.4.0                  — explicit version
//   node scripts/release.mjs 1.4.0-beta.0           — prerelease
//   node scripts/release.mjs patch --dir=packages/core
//   node scripts/release.mjs patch --yes            — skip the dry-run confirmation
//
// Target package directory resolution (first match wins):
//   1. --dir=<path> flag
//   2. "release": { "dir": "<path>" } in the repo-root package.json
//   3. "." (repo root — single-package repo)
//
// What it does, in order:
//   1. Check npm login (npm whoami) — bail out with instructions if not logged in.
//   2. Resolve target version (bump current, or resume an unfinished release).
//   3. Run the package's "check" script.
//   4. Run the package's "build" script.
//   5. `npm publish --dry-run` and print the result.
//   6. Ask for confirmation (default Y) before publishing for real.
//   7. Publish — skipped if this version is already on the registry.
//   8. Update CHANGELOG.md from conventional-commit log since the last tag.
//   9. Commit + tag + push — only reached after a successful (or already-done) publish.
//
// Idempotent throughout: safe to re-run after any failure. Each step checks
// current state before acting, so a re-run never double-bumps, double-commits,
// double-tags, or errors on "version already published".
//
// Prerequisites: npm login  (or NPM_TOKEN env var for CI, which skips the prompt)

import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';

const args = process.argv.slice(2);
const flags = Object.fromEntries(
  args.filter((a) => a.startsWith('--')).map((a) => {
    const [k, v] = a.slice(2).split('=');
    return [k, v ?? true];
  }),
);
const bumpArg = args.find((a) => !a.startsWith('--'));

const DIR = resolveDir();
const PKG_PATH = `${DIR}/package.json`;
const PKG_NAME = JSON.parse(readFileSync(PKG_PATH, 'utf8')).name;
const CHANGELOG_PATH = `${DIR}/CHANGELOG.md`;

const sh = (cmd) => execSync(cmd, { stdio: 'pipe', encoding: 'utf8' }).trim();
const run = (cmd) => execSync(cmd, { stdio: 'inherit' });
// pnpm's `-C <dir>` flag mishandles `publish`/`version` in some versions — use
// a real cwd instead of the flag for anything that needs to run inside DIR.
const runIn = (cmd, cwd) => execSync(cmd, { stdio: 'inherit', cwd });

function resolveDir() {
  if (flags.dir) return flags.dir;
  if (existsSync('package.json')) {
    const rootPkg = JSON.parse(readFileSync('package.json', 'utf8'));
    if (rootPkg.release?.dir) return rootPkg.release.dir;
  }
  return '.';
}

async function confirm(question, defaultYes = true) {
  if (flags.yes) return true;
  if (!process.stdin.isTTY) {
    console.error('✗ Not running in a TTY — pass --yes to skip the confirmation (e.g. in CI).');
    process.exit(1);
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`${question} ${defaultYes ? '(Y/n)' : '(y/N)'} `)).trim().toLowerCase();
  rl.close();
  if (!answer) return defaultYes;
  return answer === 'y' || answer === 'yes';
}

function ensureNpmLogin() {
  try {
    const user = sh('npm whoami');
    console.log(`→ npm logged in as ${user}`);
  } catch {
    console.error('✗ Not logged in to npm. Run `npm login` (or set NPM_TOKEN for CI) and try again.');
    process.exit(1);
  }
}

const currentVersion = () => JSON.parse(readFileSync(PKG_PATH, 'utf8')).version;
const tagExists = (v) => sh(`git tag -l v${v}`) !== '';
const isPublished = (v) => {
  try {
    sh(`npm view ${PKG_NAME}@${v} version`);
    return true;
  } catch {
    return false;
  }
};
const isPushed = (v) => {
  try {
    return sh(`git ls-remote --tags origin v${v}`) !== '';
  } catch {
    return false;
  }
};

function buildChangelogSection(version) {
  const tags = sh('git tag -l "v*" --sort=-v:refname').split('\n').filter(Boolean);
  const prevTag = tags.find((t) => t !== `v${version}`);
  const range = prevTag ? `${prevTag}..HEAD` : '';
  const log = sh(`git log ${range} --pretty=format:%s -- ${DIR}`).split('\n').filter(Boolean);

  const groups = { feat: 'Features', fix: 'Fixes', refactor: 'Refactors', docs: 'Docs', chore: 'Chores', other: 'Other' };
  const buckets = Object.fromEntries(Object.keys(groups).map((k) => [k, []]));
  for (const subject of log) {
    const m = subject.match(/^(\w+)(\(.+?\))?!?:\s*(.+)/);
    const type = m && groups[m[1]] ? m[1] : 'other';
    buckets[type].push(m ? m[3] : subject);
  }

  let section = `## v${version} - ${new Date().toISOString().slice(0, 10)}\n\n`;
  for (const [key, label] of Object.entries(groups)) {
    if (!buckets[key].length) continue;
    section += `### ${label}\n\n${buckets[key].map((l) => `- ${l}`).join('\n')}\n\n`;
  }
  return section;
}

function updateChangelog(version) {
  const heading = `## v${version}`;
  const existing = existsSync(CHANGELOG_PATH) ? readFileSync(CHANGELOG_PATH, 'utf8') : '# Changelog\n';
  if (existing.includes(heading)) return false;

  const section = buildChangelogSection(version);
  const insertAt = existing.indexOf('\n') + 1;
  writeFileSync(CHANGELOG_PATH, `${existing.slice(0, insertAt)}\n${section}${existing.slice(insertAt)}`);
  try {
    execSync(`npx --no-install prettier --write ${CHANGELOG_PATH}`, { stdio: 'pipe' });
  } catch {
    // no local prettier — leave the hand-formatted version as-is
  }
  console.log(`→ Added changelog section for v${version}`);
  return true;
}

async function main() {
  ensureNpmLogin();

  // ── 1. Resolve target version ───────────────────────────────────────────
  const current = currentVersion();
  const currentFinished = tagExists(current) && isPublished(current) && isPushed(current);

  let target = current;
  if (bumpArg) {
    if (!currentFinished) {
      console.log(`→ v${current} not fully released yet — resuming it, ignoring "${bumpArg}"`);
    } else {
      runIn(`npm version ${bumpArg} --no-git-tag-version`, DIR);
      target = currentVersion();
      console.log(`→ Bumping: ${current} → ${target}`);
    }
  } else if (currentFinished) {
    console.log(`→ v${current} already released. Nothing to do.`);
  }

  // ── 2. Preflight: check + build ───────────────────────────────────────────
  console.log('→ Running checks …');
  runIn('pnpm run check', DIR);
  console.log('→ Building …');
  runIn('pnpm run build', DIR);

  // ── 3. Publish: dry-run → confirm → real (skip if already on npm) ────────
  if (isPublished(target)) {
    console.log(`→ v${target} already on npm, skipping publish`);
  } else {
    console.log('→ Dry run …');
    runIn('pnpm publish --no-git-checks --ignore-scripts --dry-run', DIR);

    const proceed = await confirm(`Publish ${PKG_NAME}@${target} for real?`, true);
    if (!proceed) {
      console.log('Aborted before publish. Re-run the same command later to resume.');
      process.exit(0);
    }

    console.log('→ Publishing to npm …');
    runIn('pnpm publish --no-git-checks --ignore-scripts', DIR);
  }

  // ── 4. Changelog (skip if section already present) ───────────────────────
  const changelogChanged = updateChangelog(target);

  // ── 5. Commit (skip if nothing to commit) ─────────────────────────────────
  const pkgChanged = sh(`git status --porcelain ${PKG_PATH}`) !== '';
  if (pkgChanged || changelogChanged) {
    run(`git add ${PKG_PATH} ${CHANGELOG_PATH}`);
    run(`git commit -m "${pkgChanged ? `chore: release v${target}` : `docs: changelog for v${target}`}"`);
  } else {
    console.log('→ Nothing to commit');
  }

  // ── 6. Tag — create if missing, re-point if it's stale (e.g. left over ───
  //        from an earlier abandoned release attempt) ───────────────────────
  const head = sh('git rev-parse HEAD');
  if (!tagExists(target)) {
    run(`git tag v${target}`);
    console.log(`→ Tagged v${target}`);
  } else if (sh(`git rev-parse v${target}`) !== head) {
    run(`git tag -f v${target}`);
    console.log(`→ Tag v${target} pointed at a stale commit — moved to HEAD`);
  } else {
    console.log(`→ Tag v${target} already up to date`);
  }

  // ── 7. Push (idempotent, force-updates the tag only if it actually moved) ─
  console.log('→ Pushing …');
  run('git push origin HEAD');
  const remoteTagCommit = (() => {
    try {
      return sh(`git ls-remote --tags origin v${target}`).split(/\s+/)[0] || null;
    } catch {
      return null;
    }
  })();
  if (remoteTagCommit !== sh(`git rev-parse v${target}`)) {
    run(`git push origin v${target} --force`);
  } else {
    console.log(`→ Tag v${target} already on remote and up to date`);
  }

  console.log(`\n✓ v${target} released.`);
}

main();
