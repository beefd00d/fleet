import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const folders = ['src/components', 'src/routes', 'src/shared', 'src/functions'];
const files = folders.flatMap((folder) =>
  readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .filter((name) => /\.tsx?$/.test(name))
    .map((name) => join(folder, name)),
);

it('makes no command in the browser that changes who gets in, because only the server judges it', () => {
  const changing = /\b(ufw|iptables|nft|usermod|gpasswd|loginctl|visudo) |by_hand['"], *reason: *[`'"]/;
  expect(files.length).toBeGreaterThan(100);
  expect(files.filter((file) => changing.test(readFileSync(file, 'utf8')))).toEqual([]);
});
