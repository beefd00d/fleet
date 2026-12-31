import type { DnsSave, OtherRecord, PointedName, ShownRecord } from '../../shared';

const hasWords = (search: string, texts: readonly (string | null | undefined)[]) => {
  const text = texts.filter(Boolean).join(' ').toLowerCase();
  return search
    .toLowerCase()
    .split(/\s+/)
    .every((word) => text.includes(word));
};

const textsOf = ({ content, guest, owners, outside, newAddress }: ShownRecord) => [
  content,
  newAddress,
  guest,
  outside?.state === 'changed' ? outside.content : null,
  ...owners.map(({ machineName }) => machineName),
];

/** In names, addresses and machines. */
export const searchNames = <Name extends PointedName>(names: readonly Name[], search: string) =>
  names.filter(({ name, runsOn, records }) =>
    hasWords(search, [name, runsOn?.machineName, ...records.flatMap(textsOf)]),
  );

/** In names and values. */
export const searchOthers = <Other extends OtherRecord>(others: readonly Other[], search: string) =>
  others.filter(({ name, content, outside }) =>
    hasWords(search, [name, content, outside?.state === 'changed' ? outside.content : null]),
  );

export const searchHistory = (history: readonly DnsSave[], search: string) =>
  history.filter(({ reason, actor, changes }) =>
    hasWords(search, [
      reason,
      actor,
      ...changes.flatMap(({ type, name, before, after }) => [type, name, before, after]),
    ]),
  );
