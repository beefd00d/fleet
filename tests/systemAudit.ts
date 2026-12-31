import { readFileSync } from 'node:fs';

export interface AuditAnswer {
  status: string;
  value?: unknown;
  problems?: string[];
  reason?: string;
}
export interface RecordedAudit {
  schema_version: number;
  sections: Record<string, Record<string, AuditAnswer>>;
}

const recorded = (name: string) =>
  JSON.parse(readFileSync(`tests/recorded/fleetAudit/${name}.json`, 'utf8')) as RecordedAudit;

/** The answer of a machine after its setup, with the checks that a later fleet-audit adds. A new copy each time. */
export function createFullAudit(): RecordedAudit {
  const audit = recorded('machine-after-setup');
  for (const [section, checks] of Object.entries(recorded('later-checks').sections)) {
    audit.sections[section] = { ...audit.sections[section], ...checks };
  }
  // The sample is a rented machine without Proxmox.
  audit.sections.proxmox = { node: { status: 'unknown', reason: 'not installed' } };
  return audit;
}

/** The value of a check, to change it in place. */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- the caller says what the sample holds
export function valueOf<Value>(audit: RecordedAudit, name: string): Value {
  const [section = '', check = ''] = name.split('.');
  const found = audit.sections[section]?.[check];
  if (!found) throw new Error(`The sample has no ${name}`);
  return found.value as Value;
}

export function setAnswer(audit: RecordedAudit, name: string, answer: AuditAnswer) {
  const [section = '', check = ''] = name.split('.');
  audit.sections[section] = { ...audit.sections[section], [check]: answer };
}
