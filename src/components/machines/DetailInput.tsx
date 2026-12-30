import { useSuspenseQuery } from '@tanstack/react-query';
import { AutoComplete, Input, InputNumber, Select, Switch } from 'antd';
import { rolesQuery, suggestionsQuery } from '../../functions/catalog';
import type { MachinePage } from '../../server/machines/readMachine';
import {
  centralRoleCode,
  kindsWithParent,
  machineKindLabels,
  machineKinds,
  trafficCountingLabels,
  trafficCountingMethods,
  type DetailField,
  type MachineDetails,
} from '../../shared';

const centsPerDollar = 100;
/** Above the input, because the buttons to save and cancel are below it. */
const listPlacement = 'topLeft';

interface DetailInputProps {
  field: DetailField;
  machine: MachinePage;
  /** The details with what the owner has entered so far. */
  draft: MachineDetails;
  /** Everything that saving this field changes, and not only what is different since the last call. */
  onChange: (changes: Partial<MachineDetails>) => void;
  inputProps: {
    autoFocus: boolean;
    status?: 'error';
    'aria-label': string;
    'aria-invalid'?: boolean;
    'aria-describedby'?: string;
  };
}

/** The input for one field that the owner enters. A new field does not compile without one. */
export function DetailInput({ field, machine, draft, onChange, inputProps }: DetailInputProps) {
  const { data: roles } = useSuspenseQuery(rolesQuery());
  const { data: suggestions } = useSuspenseQuery(suggestionsQuery());
  const { status: _status, ...switchProps } = inputProps;

  switch (field) {
    case 'purpose':
    case 'productName':
    case 'providerLabel':
      return (
        <Input
          {...inputProps}
          value={draft[field] ?? ''}
          placeholder={linePlaceholders[field]}
          onChange={({ target }) => onChange({ [field]: target.value })}
        />
      );
    case 'consoleUrl':
      return (
        <Input
          {...inputProps}
          inputMode="url"
          value={draft.consoleUrl ?? ''}
          placeholder="https://"
          onChange={({ target }) => onChange({ consoleUrl: target.value || null })}
        />
      );
    case 'placementNotes':
    case 'notes':
      return (
        <Input.TextArea
          {...inputProps}
          autoSize={{ minRows: 3, maxRows: 20 }}
          value={draft[field] ?? ''}
          placeholder={
            field === 'notes' ? 'Markdown' : 'Rules for what may run here, such as: Keep free for client work'
          }
          onChange={({ target }) => onChange({ [field]: target.value })}
        />
      );
    case 'kind':
      return (
        <Select
          {...inputProps}
          placement={listPlacement}
          defaultOpen
          value={draft.kind}
          options={machineKinds
            .filter((kind) => !kindsWithParent.includes(kind))
            .map((kind) => ({ value: kind, label: machineKindLabels[kind] }))}
          onChange={(kind) => onChange({ kind })}
        />
      );
    case 'trafficCounting':
      return (
        <Select
          {...inputProps}
          placement={listPlacement}
          defaultOpen
          value={draft.trafficCounting}
          options={trafficCountingMethods.map((method) => ({ value: method, label: trafficCountingLabels[method] }))}
          onChange={(trafficCounting) => onChange({ trafficCounting })}
        />
      );
    case 'additionalRoleCodes':
      return (
        <Select
          {...inputProps}
          placement={listPlacement}
          mode="multiple"
          optionFilterProp="label"
          value={draft.additionalRoleCodes}
          placeholder="Only if it has more than one role"
          options={roles
            .filter(({ id, code }) => id !== machine.primaryRoleId && code !== centralRoleCode)
            .map(({ code, name, summary }) => ({ value: code, label: summary ? `${name}: ${summary}` : name }))}
          onChange={(additionalRoleCodes) => onChange({ additionalRoleCodes })}
        />
      );
    case 'tags':
      return (
        <Select
          {...inputProps}
          placement={listPlacement}
          mode="tags"
          value={draft.tags}
          placeholder="Type a tag and press Enter"
          options={suggestions.tags.map((value) => ({ value }))}
          onChange={(tags) => onChange({ tags })}
        />
      );
    case 'providerName':
      return (
        <AutoComplete
          {...inputProps}
          placement={listPlacement}
          allowClear
          // Otherwise Enter takes the first suggestion, also when it only contains what was typed.
          defaultActiveFirstOption={false}
          value={draft.providerName ?? ''}
          placeholder="Type a name"
          showSearch={{
            filterOption: (text, option) => Boolean(option?.value.toLowerCase().includes(text.toLowerCase())),
          }}
          options={suggestions.providers.map((value) => ({ value }))}
          // Clearing it gives no text at all.
          onChange={(providerName?: string) => onChange({ providerName: providerName ?? null })}
        />
      );
    case 'alwaysOn':
      return (
        <div>
          <Switch {...switchProps} checked={draft.alwaysOn} onChange={(alwaysOn) => onChange({ alwaysOn })} />
        </div>
      );
    case 'acceptsNewServices':
      return (
        <div>
          <Switch
            {...switchProps}
            checked={draft.acceptsNewServices}
            onChange={(acceptsNewServices) => onChange({ acceptsNewServices })}
          />
          <div className="mt-1 text-text-secondary">
            Told to AI agents as a fact. Fleet itself does nothing with it.
          </div>
        </div>
      );
    case 'trafficUnmetered':
      return (
        <div>
          <Switch
            {...switchProps}
            checked={draft.trafficUnmetered}
            onChange={(trafficUnmetered) =>
              onChange({
                trafficUnmetered,
                ...(trafficUnmetered && machine.details.trafficAllowanceTb !== null && { trafficAllowanceTb: null }),
              })
            }
          />
        </div>
      );
    case 'priceCents':
      return (
        <InputNumber<string | number>
          {...inputProps}
          className="w-full"
          inputMode="decimal"
          prefix="$"
          value={draft.priceCents === null ? null : draft.priceCents / centsPerDollar}
          // A pasted price such as $1,200 is no number otherwise, and would be dropped without a word.
          parser={(text) => (text ?? '').replace(/[$,\s]/g, '')}
          onChange={(price) =>
            onChange({ priceCents: price === null ? null : Math.round(Number(price) * centsPerDollar) })
          }
        />
      );
    case 'termMonths':
    case 'networkGbps':
    case 'trafficAllowanceTb':
    case 'trafficResetDay':
      return (
        // No limits here: the input would change a number that is too large without a word. The schema refuses it.
        <InputNumber
          {...inputProps}
          className="w-full"
          inputMode="decimal"
          value={draft[field]}
          {...numberTexts[field]}
          onChange={(value) => onChange({ [field]: value })}
        />
      );
    case 'renewalDate':
      return (
        <Input
          {...inputProps}
          type="date"
          value={draft.renewalDate ?? ''}
          onChange={({ target }) => onChange({ renewalDate: target.value || null })}
        />
      );
  }
}

const linePlaceholders = {
  purpose: 'One line about what it does',
  productName: 'Exactly as the provider writes it',
  providerLabel: 'What it is called there',
};

const numberTexts = {
  termMonths: { suffix: 'months', placeholder: '1, 12 or 24' },
  networkGbps: { suffix: 'Gbit/s', placeholder: 'As advertised' },
  trafficAllowanceTb: { suffix: 'TB a month', placeholder: 'Unknown' },
  trafficResetDay: { placeholder: 'Unknown' },
};
