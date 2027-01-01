import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { machineTabNames, mainPages, settingsPages, splitPageReferences } from '../../src/shared';

/** The links of a text, with where each leads. */
const linksOf = (text: string) =>
  splitPageReferences(text).flatMap(({ text: part, reference }) =>
    reference ? [[part, 'path' in reference ? reference.path : `tab ${reference.tab}`]] : [],
  );

describe('splitPageReferences', () => {
  it('finds several pages in one text, and leaves what is between them', () => {
    const text = 'Enter it in Settings > Integrations, then look at the page Domains or the tab Storage.';
    expect(splitPageReferences(text)).toEqual([
      { text: 'Enter it in ', reference: null },
      { text: 'Settings > Integrations', reference: { path: '/settings/integrations' } },
      { text: ', then look at the page ', reference: null },
      { text: 'Domains', reference: { path: '/domains' } },
      { text: ' or the tab ', reference: null },
      { text: 'Storage', reference: { tab: 'storage' } },
      { text: '.', reference: null },
    ]);
  });

  it('finds a page at the start, at the end, and as the whole text', () => {
    expect(splitPageReferences('Settings > Schedules has it. See Settings > Health limits')).toEqual([
      { text: 'Settings > Schedules', reference: { path: '/settings/schedules' } },
      { text: ' has it. See ', reference: null },
      { text: 'Settings > Health limits', reference: { path: '/settings/health' } },
    ]);
    expect(linksOf('Settings > Setup')).toEqual([['Settings > Setup', '/settings/setup']]);
  });

  it('leaves a text without a page as it is', () => {
    expect(splitPageReferences('Port 22 does not answer')).toEqual([
      { text: 'Port 22 does not answer', reference: null },
    ]);
    expect(splitPageReferences('')).toEqual([]);
  });

  it('keeps markup, addresses and paths as text', () => {
    const before = '<a href="https://example.dev">x</a> & &lt;b&gt; [x](/domains) /settings/updates ';
    expect(splitPageReferences(`${before}Settings > Updates<br>`)).toEqual([
      { text: before, reference: null },
      { text: 'Settings > Updates', reference: { path: '/settings/updates' } },
      { text: '<br>', reference: null },
    ]);
  });

  it('takes only whole names', () => {
    for (const text of ['Settings > Checksums', 'Settings > Health', 'the page Domainsfoo', 'mypage Domains']) {
      expect(linksOf(text)).toEqual([]);
    }
  });

  it('takes "the page Updates" for the one of the menu, and the other for the one of Settings', () => {
    expect(linksOf('the page Updates, Settings > Updates, the page Schedules')).toEqual([
      ['Updates', '/updates'],
      ['Settings > Updates', '/settings/updates'],
      ['Schedules', '/settings/schedules'],
    ]);
  });

  it('knows the other ways in which a text names a page of a machine', () => {
    expect(
      linksOf(
        'Run its setup again from Jobs, under Addresses, under Hardware, on the page of the machine, the finding about public SSH',
      ),
    ).toEqual([
      ['Jobs', 'tab jobs'],
      ['Addresses', 'tab addresses'],
      ['Hardware', 'tab hardware'],
      ['page of the machine', 'tab overview'],
      ['finding about public SSH', 'tab checks'],
    ]);
  });

  it('never makes a link of a page of an outside service or of another machine', () => {
    for (const text of [
      'The new token could not be removed from Pulse. Remove it there, under Settings > API Tokens',
      'Do it there, under System and then Update',
      'Look at Firewall in the panel of the node',
      'Run "Full setup check" first, on its page under Schedules',
    ]) {
      expect(splitPageReferences(text)).toEqual([{ text, reference: null }]);
    }
  });
});

const sources = readdirSync('src', { recursive: true, encoding: 'utf8' })
  .filter((file) => /\.tsx?$/.test(file) && file !== 'routeTree.gen.ts')
  .map((file) => `src/${file}`)
  .map((file) => ({ file, source: readFileSync(file, 'utf8').replaceAll('&gt;', '>') }));

/** What stands in `src` for a page, such as `Settings > Checks first`, each with the file that it is in. */
const findNamed = (pattern: RegExp) =>
  sources.flatMap(({ file, source }) => [...source.matchAll(pattern)].map(([found]) => ({ file, found })));

const startsWithLink = (text: string, before: string) =>
  splitPageReferences(text).some(({ reference }, index, parts) => {
    const start = parts.slice(0, index).reduce((length, part) => length + part.text.length, 0);
    return reference !== null && start === before.length;
  });

describe('the texts in src', () => {
  // Names of an outside service. Whoever adds one adds it to `phrases` in `pageReferences.ts` too.
  // The page General comes with the change that moves the limits there. Take it out of here then.
  const elsewhere = ['Settings > API Tokens', 'Settings > General'];
  // Of the page Domains, which shows these texts itself.
  const tabsOfDomains = ['tab History'];

  it('name only pages of Settings that are on the list', () => {
    const named = findNamed(/Settings > [A-Za-z][\w -]*/g);
    expect(named.length).toBeGreaterThan(15);
    expect(
      named.filter(({ found }) => !startsWithLink(found, '') && !elsewhere.some((name) => found.startsWith(name))),
    ).toEqual([]);
    expect(findNamed(/\b(?:under|in|on) Settings, [A-Z]\w+/g)).toEqual([]);
  });

  it('name only pages and tabs that are on the list', () => {
    const named = [
      ...findNamed(/\bpage [A-Z][\w ]*/g).map((entry) => ({ ...entry, before: 'page ' })),
      ...findNamed(/\btab [A-Z][\w ]*/g).map((entry) => ({ ...entry, before: 'tab ' })),
    ];
    expect(named.length).toBeGreaterThan(20);
    expect(
      named.filter(
        ({ found, before }) => !startsWithLink(found, before) && !tabsOfDomains.some((name) => found.startsWith(name)),
      ),
    ).toEqual([]);
  });

  it('name a tab or page after "from" or "under" only in a way that is on the list', () => {
    const names = [...new Set([mainPages, settingsPages, machineTabNames].flatMap((list) => Object.values(list)))];
    const named = findNamed(new RegExp(`\\b(?:from|under) (?:${names.join('|')})\\b`, 'g'));
    expect(named.length).toBeGreaterThan(5);
    // The first two are TrueNAS itself, and the last is the tab of a machine that the text cannot know.
    const withoutLink = ['from TrueNAS', 'under System', 'under Schedules'];
    expect(
      named.filter(({ found }) => !startsWithLink(found, `${found.split(' ')[0]} `) && !withoutLink.includes(found)),
    ).toEqual([]);
  });

  it('have a tab on the page of a machine for every name on the list', () => {
    const page = readFileSync('src/components/machines/MachinePage.tsx', 'utf8');
    const shown = [...page.matchAll(/\bkey: '(\w+)'/g)].map(([, key]) => key);
    expect(new Set(shown)).toEqual(new Set(Object.keys(machineTabNames)));
  });

  it('have a route for every page on the list', () => {
    const routes = readFileSync('src/routeTree.gen.ts', 'utf8');
    for (const path of [...Object.keys(mainPages), ...Object.keys(settingsPages)]) {
      expect(routes).toMatch(new RegExp(`'${path}/?': typeof`));
    }
    const settingsRoutes = [...routes.matchAll(/^ {2}'(\/settings\/[\w-]+)': typeof/gm)].map(([, path]) => path);
    expect(new Set(settingsRoutes)).toEqual(new Set(Object.keys(settingsPages)));
  });
});
