import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { unwrapNotes } from './unwrapNotes.mjs';

// Used by .github/workflows/release.yml. Plain Node without packages, because it runs next to the right to sign.
//   node scripts/release.mjs check <tag>
//   node scripts/release.mjs describe <version> <image name> <digest of web> <digest of worker>
//   node scripts/release.mjs notes <version> <file to write>

const composeFile = 'bootstrap/roles/fleet_app/files/compose.yaml';
const releaseFile = 'fleet-release.json';
/** Raise it together with RELEASE_FORMAT in bootstrap/roles/fleet_app/files/fleet. Older updaters then refuse. */
const releaseFormat = 1;
const digestPattern = /^sha256:[0-9a-f]{64}$/;

function check(tag) {
  const version = /^v((?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2})$/.exec(tag ?? '')?.[1];
  if (!version) {
    throw new Error(`${tag} is not a version tag such as v1.2.3`);
  }
  const versions = {
    'package.json': JSON.parse(readFileSync('package.json', 'utf8')).version,
    'bootstrap/VERSION': readFileSync('bootstrap/VERSION', 'utf8').trim(),
  };
  for (const [file, found] of Object.entries(versions)) {
    if (found !== version) {
      throw new Error(`${file} says ${found}, and the tag says ${version}`);
    }
  }
  readNotes(version);
  console.log(`${version} can be released`);
}

/** Says what the owner reads in Fleet before an update. Returns whether the machine's own setup changes too. */
function readNotes(version) {
  const file = `releases/${version}.md`;
  if (!existsSync(file)) {
    throw new Error(`${file} is missing. Every release needs notes in plain language`);
  }
  const notes = readFileSync(file, 'utf8');
  for (const heading of ['What changed', 'To do by hand']) {
    const text = notes.split(`## ${heading}\n`)[1]?.split('\n## ')[0]?.trim();
    if (!text) {
      throw new Error(`${file} needs text under the heading "## ${heading}"`);
    }
  }
  const answers = [...notes.matchAll(/^Machine setup: (changed|unchanged)$/gm)];
  if (answers.length !== 1) {
    throw new Error(`${file} needs one line "Machine setup: changed" or "Machine setup: unchanged"`);
  }
  return answers[0][1] === 'changed';
}

function describe(version, imageName, webDigest, workerDigest) {
  for (const digest of [webDigest, workerDigest]) {
    if (!digestPattern.test(digest ?? '')) {
      throw new Error(`${digest} is not the digest of an image`);
    }
  }
  const release = {
    format: releaseFormat,
    version,
    images: { web: `${imageName}@${webDigest}`, worker: `${imageName}@${workerDigest}` },
    compose: readFileSync(composeFile, 'utf8'),
    changesMachineSetup: readNotes(version),
  };
  writeFileSync(releaseFile, `${JSON.stringify(release, null, 2)}\n`);
}

const [command, ...values] = process.argv.slice(2);
if (command === 'check') {
  check(values[0]);
} else if (command === 'describe' && values.length === 4) {
  describe(...values);
} else if (command === 'notes' && values.length === 2) {
  const [version, file] = values;
  readNotes(version);
  writeFileSync(file, unwrapNotes(readFileSync(`releases/${version}.md`, 'utf8')));
} else {
  throw new Error(
    'Use "check <tag>", "describe <version> <image name> <digest of web> <digest of worker>" or "notes <version> <file>"',
  );
}
