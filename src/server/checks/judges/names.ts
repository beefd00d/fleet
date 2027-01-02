import { Evidence, makeId, showText, type Judge, type ObservedItem } from '../observation';

export const judgeNames: Judge = (subject) => {
  const { records } = subject;
  // Fleet made none for this machine.
  if (records.length === 0) return null;
  const evidence = new Evidence(subject);
  // Everything here comes from the reading of the domains, so a machine that does not answer changes nothing.
  evidence.problems.length = 0;
  const items = records.flatMap(({ record, name: wholeName, address }): ObservedItem[] => {
    const name = showText(wholeName);
    const common = { expected: showText(record.content), severity: 'warning' as const };
    const id = makeId('record', record.type, name);
    if (record.outside?.state === 'deleted') {
      const meaning = "Someone deleted it at the domain's provider, so the machine cannot be found by this name.";
      return [{ ...common, id, value: `${name} (${record.type}) is gone`, meaning }];
    }
    if (record.outside) {
      const meaning = "Someone changed it at the domain's provider. Choose the correct version on the Domains page.";
      return [{ ...common, id, value: `${name} (${record.type}) is ${showText(record.outside.content)}`, meaning }];
    }
    if (address === null || address === record.content) return [];
    const meaning =
      'The primary address of the machine has changed. You can point the name at the new one on the Domains page.';
    return [
      { ...common, expected: address, id, value: `${name} (${record.type}) is ${showText(record.content)}`, meaning },
    ];
  });
  // Without an address nobody knows whether the name is right.
  const unknownIds = records
    .filter(({ address }) => address === null)
    .map(({ record, name }) => makeId('record', record.type, showText(name)));
  return { ...evidence.found(items), cannotTell: ({ id }) => unknownIds.includes(id) };
};
