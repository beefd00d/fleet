import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanLocations, cleanWordList } from './cleanSeedData';

// Only for development. The results are committed, because either address could disappear or change.
const seedDirectory = 'data';
const sources = [
  {
    address: 'http://web.archive.org/web/20090918202746/http://tothink.com/mnemonic/wordlist.txt',
    file: 'words.txt',
    clean: cleanWordList,
  },
  {
    address: 'https://r2.datahub.io/cluml234f0000jt08liism230/main/raw/data/code-list.csv',
    file: 'locations.tsv',
    clean: cleanLocations,
  },
];

for (const { address, file, clean } of sources) {
  try {
    const response = await fetch(address);
    if (!response.ok) throw new Error(`The server answered with ${response.status}`);
    writeFileSync(join(seedDirectory, file), clean(await response.text()));
    console.log(`Saved ${file}`);
  } catch (error) {
    // The other file is still worth having. Nothing is written for the one that failed.
    console.error(`${file} was not changed:`, error);
    process.exitCode = 1;
  }
}
