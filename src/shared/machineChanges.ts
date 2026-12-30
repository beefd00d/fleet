import { machineKindLabels, trafficCountingLabels } from './labels';
import type { MachineDetails } from './machines';

export type DetailField = keyof MachineDetails;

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
  [Field in DetailField]: [label: string, format: (value: MachineDetails[Field]) => string];
};

/** How each field is named and written, on the page, in the question before a change and in the event after it. */
const descriptions: Descriptions = {
  kind: ['Kind', (kind) => machineKindLabels[kind]],
  purpose: ['Purpose', text],
  additionalRoleCodes: ['Additional roles', list],
  tags: ['Tags', list],
  alwaysOn: ['Always on', yesOrNo],
  isHomeGateway: ['Home gateway', yesOrNo],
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

export const detailLabel = (field: DetailField) => descriptions[field][0];

const writeValue = <Field extends DetailField>(
  [, format]: Descriptions[Field],
  field: Field,
  details: MachineDetails,
): string => format(details[field]);

/** The value of a field in words, as in a question or an event. */
export const detailText = (field: DetailField, details: MachineDetails) =>
  writeValue(descriptions[field], field, details);

// The order of roles and tags means nothing. Values are compared and not their texts, which can be equal by accident.
const comparable = (value: MachineDetails[DetailField]) =>
  JSON.stringify(Array.isArray(value) ? [...value].sort() : value);

export const isSameDetail = (field: DetailField, before: MachineDetails, after: MachineDetails) =>
  comparable(before[field]) === comparable(after[field]);

export const listChanges = (before: MachineDetails, after: MachineDetails): FieldChange[] =>
  (Object.keys(descriptions) as DetailField[])
    .filter((field) => !isSameDetail(field, before, after))
    .map((field) => ({
      label: detailLabel(field),
      before: detailText(field, before),
      after: detailText(field, after),
    }));
