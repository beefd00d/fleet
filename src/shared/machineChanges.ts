import { machineKindLabels, trafficCountingLabels } from './labels';
import type { MachineDetails } from './machines';

export interface FieldChange {
  label: string;
  before: string;
  after: string;
}

const emptyText = 'empty';
const centsPerDollar = 100;

const text = (value: string | number | null) => (value === null ? emptyText : String(value));
const list = (values: string[]) => (values.length === 0 ? emptyText : [...values].sort().join(', '));
const yesOrNo = (value: boolean) => (value ? 'yes' : 'no');
const withUnit = (unit: string) => (value: number | null) => (value === null ? emptyText : `${value} ${unit}`);

export const formatPrice = (cents: number) =>
  `$${(cents / centsPerDollar).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

type Descriptions = {
  [Field in keyof MachineDetails]: [label: string, format: (value: MachineDetails[Field]) => string];
};

/** How each field is named and written, in the form, in the question before a change and in the event after it. */
const descriptions: Descriptions = {
  kind: ['Kind', (kind) => machineKindLabels[kind]],
  purpose: ['Purpose', text],
  additionalRoleCodes: ['Additional roles', list],
  tags: ['Tags', list],
  alwaysOn: ['Always on', yesOrNo],
  acceptsNewServices: ['Accepts new services', yesOrNo],
  placementNotes: ['Placement notes', text],
  notes: ['Notes', text],
  providerName: ['Provider', text],
  productName: ['Product name', text],
  providerLabel: ["Label in the provider's dashboard", text],
  consoleUrl: ['Emergency console', text],
  priceCents: ['Price per term', (cents) => (cents === null ? emptyText : formatPrice(cents))],
  termMonths: ['Term', withUnit('months')],
  renewalDate: ['Renewal date', text],
  networkGbps: ['Port speed', withUnit('Gbit/s')],
  trafficUnmetered: ['Unmetered traffic', yesOrNo],
  trafficAllowanceTb: ['Traffic allowance', withUnit('TB a month')],
  trafficResetDay: ['Traffic starts again on day', text],
  trafficCounting: ['How traffic counts', (method) => trafficCountingLabels[method]],
};

export const detailLabel = (field: keyof MachineDetails) => descriptions[field][0];

// The order of roles and tags means nothing. Values are compared and not their texts, which can be equal by accident.
const comparable = (value: MachineDetails[keyof MachineDetails]) =>
  JSON.stringify(Array.isArray(value) ? [...value].sort() : value);

export function listChanges(before: MachineDetails, after: MachineDetails): FieldChange[] {
  const describe = <Field extends keyof MachineDetails>(
    field: Field,
    [label, format]: Descriptions[Field],
  ): FieldChange => ({ label, before: format(before[field]), after: format(after[field]) });
  return (Object.keys(descriptions) as (keyof MachineDetails)[])
    .filter((field) => comparable(before[field]) !== comparable(after[field]))
    .map((field) => describe(field, descriptions[field]));
}
