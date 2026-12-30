import { useSuspenseQuery } from '@tanstack/react-query';
import { AutoComplete, Input, Select, Switch, type InputProps } from 'antd';
import { useState } from 'react';
import { rolesQuery, suggestionsQuery } from '../../functions/catalog';
import type { MachinePage } from '../../server/machines/readMachine';
import {
  centralRoleCode,
  isHostRole,
  listKinds,
  trafficCountingLabels,
  trafficCountingMethods,
  type DetailField,
  type MachineDetails,
  type MachineKind,
} from '../../shared';
import { KindSelect } from './KindSelect';

const centsPerDollar = 100;
/** Above the input, because the buttons to save and cancel are below it. */
const listPlacement = 'topLeft';

interface DetailInputProps {
  field: DetailField;
  /** What the choices depend on. A machine that is being added has none yet. */
  machine?: Pick<MachinePage, 'primaryRoleId' | 'hosting' | 'isCentral' | 'details'>;
  /** The details with what the owner has entered so far. */
  draft: Partial<MachineDetails>;
  /** Everything that saving this field changes, and not only what is different since the last call. */
  onChange: (changes: Partial<MachineDetails>) => void;
  /** While it is saved. A text that is typed then would be lost. */
  isReadOnly: boolean;
  inputProps: {
    id?: string;
    autoFocus?: boolean;
    status?: 'error';
    'aria-label': string;
    'aria-invalid'?: boolean;
    'aria-describedby'?: string;
  };
}

/** The input for one field that the owner enters. A new field does not compile without one. */
export function DetailInput({ field, machine, draft, onChange, isReadOnly, inputProps }: DetailInputProps) {
  const { data: roles } = useSuspenseQuery(rolesQuery());
  const { data: suggestions } = useSuspenseQuery(suggestionsQuery());
  // Closed after each pick. In an open list the next Enter would take the first entry instead of saving.
  const [isListOpen, setIsListOpen] = useState(false);
  const { status: _status, ...switchProps } = inputProps;

  switch (field) {
    case 'purpose':
    case 'productName':
    case 'providerLabel':
      return (
        <Input
          {...inputProps}
          readOnly={isReadOnly}
          value={draft[field] ?? ''}
          placeholder={
            field === 'productName' && draft.kind === 'network_device' ? 'Its brand and model' : linePlaceholders[field]
          }
          onChange={({ target }) => onChange({ [field]: target.value })}
        />
      );
    case 'consoleUrl':
      return (
        <Input
          {...inputProps}
          readOnly={isReadOnly}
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
          readOnly={isReadOnly}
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
        <KindSelect<MachineKind>
          {...inputProps}
          placement={listPlacement}
          defaultOpen
          value={draft.kind}
          // With the one that it has, which may be a kind that is not offered.
          kinds={machine && [...new Set([...listKinds(machine), machine.details.kind])]}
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
          open={isListOpen}
          onOpenChange={setIsListOpen}
          optionFilterProp="label"
          value={draft.additionalRoleCodes}
          placeholder="Only if it has more than one role"
          options={roles
            .filter(({ id, code }) => id !== machine?.primaryRoleId && code !== centralRoleCode && !isHostRole(code))
            .map(({ code, name, summary }) => ({ value: code, label: summary ? `${name}: ${summary}` : name }))}
          onChange={(additionalRoleCodes) => {
            onChange({ additionalRoleCodes });
            setIsListOpen(false);
          }}
        />
      );
    case 'tags':
      return (
        <Select
          {...inputProps}
          placement={listPlacement}
          mode="tags"
          open={isListOpen}
          onOpenChange={setIsListOpen}
          value={draft.tags}
          placeholder="Type a tag and press Enter"
          options={suggestions.tags.map((value) => ({ value }))}
          onChange={(tags) => {
            onChange({ tags });
            // Later, because Enter in a closed list adds the tag first and then opens the list.
            queueMicrotask(() => setIsListOpen(false));
          }}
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
    case 'isHomeGateway':
      return (
        <div>
          <Switch
            {...switchProps}
            checked={draft.isHomeGateway}
            onChange={(isHomeGateway) => onChange({ isHomeGateway })}
          />
          <div className="mt-1 text-text-secondary">
            The machine at home through which Fleet will reach the others there. It is only noted for now: Fleet does
            not use it yet.
          </div>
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
              onChange({ trafficUnmetered, ...(trafficUnmetered && { trafficAllowanceTb: null }) })
            }
          />
        </div>
      );
    case 'priceCents':
      return (
        <NumberInput
          inputProps={{ ...inputProps, readOnly: isReadOnly, prefix: '$' }}
          value={typeof draft.priceCents === 'number' ? draft.priceCents / centsPerDollar : null}
          // As it is copied from an invoice.
          ignoredCharacters={/[$,]/g}
          onChange={(price) => onChange({ priceCents: price === null ? null : Math.round(price * centsPerDollar) })}
        />
      );
    case 'termMonths':
    case 'networkGbps':
    case 'trafficAllowanceTb':
    case 'trafficResetDay':
      return (
        <NumberInput
          inputProps={{ ...inputProps, readOnly: isReadOnly, ...numberTexts[field] }}
          value={draft[field] ?? null}
          onChange={(value) => onChange({ [field]: value })}
        />
      );
    case 'renewalDate':
      return (
        <Input
          {...inputProps}
          readOnly={isReadOnly}
          type="date"
          value={draft.renewalDate ?? ''}
          onChange={({ target }) => onChange({ renewalDate: target.value || null })}
        />
      );
  }
}

interface NumberInputProps {
  inputProps: InputProps;
  value: number | null;
  ignoredCharacters?: RegExp;
  /** Gets NaN for a text that is no number, which the schema refuses. */
  onChange: (value: number | null) => void;
}

/** antd's InputNumber drops a text that it cannot read, and changes a number that is too large, both without a word. */
function NumberInput({ inputProps, value, ignoredCharacters = /\s/g, onChange }: NumberInputProps) {
  const [text, setText] = useState(value === null ? '' : String(value));
  return (
    <Input
      {...inputProps}
      inputMode="decimal"
      value={text}
      onChange={({ target }) => {
        setText(target.value);
        const digits = target.value.replace(ignoredCharacters, '').trim();
        onChange(digits === '' ? null : Number(digits));
      }}
    />
  );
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
