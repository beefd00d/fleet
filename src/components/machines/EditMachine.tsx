import {
  DrawerForm,
  ProFormDatePicker,
  ProFormDependency,
  ProFormDigit,
  ProFormMoney,
  ProFormSelect,
  ProFormSwitch,
  ProFormText,
  ProFormTextArea,
  type ProFormInstance,
} from '@ant-design/pro-components';
import { useSuspenseQuery } from '@tanstack/react-query';
import { App, AutoComplete, Button, Divider, Form } from 'antd';
import { useRef, useState } from 'react';
import { rolesQuery, suggestionsQuery } from '../../functions/catalog';
import { saveMachine } from '../../functions/machines';
import type { MachinePage } from '../../server/machines/readMachine';
import {
  centralRoleCode,
  detailLabel,
  kindsWithParent,
  listChanges,
  machineDetailsSchema,
  machineKindLabels,
  machineKinds,
  trafficCountingLabels,
  trafficCountingMethods,
  type MachineDetails,
} from '../../shared';
import { useChange, useConfirmChanges } from '../common/useChange';

const centsPerDollar = 100;

/** As the form holds them: the price in dollars, and a field that was emptied is missing. */
type FormValues = Partial<Omit<MachineDetails, 'priceCents'>> & { price?: number | null };

/** The fields that the owner enters. Hardware is not among them, because Fleet detects it. */
export function EditMachine({ machine }: { machine: MachinePage }) {
  const { data: roles } = useSuspenseQuery(rolesQuery());
  const { data: suggestions } = useSuspenseQuery(suggestionsQuery());
  const { message } = App.useApp();
  const form = useRef<ProFormInstance<FormValues>>(undefined);
  const change = useChange();
  const confirmChanges = useConfirmChanges();
  // As it was when the drawer opened. A refresh in the meantime must neither empty the form nor look confirmed.
  const [seen, setSeen] = useState(machine);
  const { details } = seen;
  const { priceCents, ...others } = details;
  const hasParent = kindsWithParent.includes(details.kind);

  const save = async ({ price, ...values }: FormValues) => {
    const emptied = Object.fromEntries(Object.entries(values).map(([field, value]) => [field, value ?? null]));
    const parsed = machineDetailsSchema.safeParse({
      ...details,
      ...emptied,
      consoleUrl: values.consoleUrl?.trim() || null,
      priceCents: typeof price === 'number' ? Math.round(price * centsPerDollar) : null,
      trafficAllowanceTb: values.trafficUnmetered ? null : (values.trafficAllowanceTb ?? null),
    });
    if (!parsed.success) {
      form.current?.setFields(
        parsed.error.issues.map((issue) => ({
          name: (issue.path[0] === 'priceCents' ? 'price' : issue.path[0]) as keyof FormValues,
          errors: [issue.message],
        })),
      );
      message.error('Some fields are not right yet');
      return false;
    }
    const changes = listChanges(details, parsed.data);
    if (changes.length === 0) return true;
    if (!(await confirmChanges('Save these changes?', changes))) return false;
    const data = { machineId: seen.id, seenUpdatedAt: seen.seenUpdatedAt, details: parsed.data };
    return Boolean(await change(() => saveMachine({ data }), 'Saved'));
  };

  return (
    <DrawerForm<FormValues>
      name="machine-details"
      title="Edit details"
      trigger={
        <Button type="primary" onClick={() => setSeen(machine)}>
          Edit details
        </Button>
      }
      // Otherwise an emptied field is missing from the values and keeps its old one.
      omitNil={false}
      formRef={form}
      drawerProps={{ destroyOnHidden: true, styles: { wrapper: { maxWidth: '100vw' } } }}
      size={560}
      initialValues={{ ...others, price: priceCents === null ? null : priceCents / centsPerDollar }}
      submitter={{ searchConfig: { submitText: 'Review changes', resetText: 'Cancel' } }}
      // antd removes only the errors of its own rules when a field changes, not those that `save` sets.
      onValuesChange={(changed: Partial<FormValues>) =>
        form.current?.setFields(Object.keys(changed).map((name) => ({ name: name as keyof FormValues, errors: [] })))
      }
      onFinish={save}
    >
      <ProFormText name="purpose" label={detailLabel('purpose')} placeholder="One line about what it does" />
      <ProFormSelect
        name="kind"
        label={detailLabel('kind')}
        allowClear={false}
        disabled={hasParent}
        options={machineKinds
          .filter((kind) => hasParent || !kindsWithParent.includes(kind))
          .map((kind) => ({ value: kind, label: machineKindLabels[kind] }))}
      />
      <ProFormSelect
        name="additionalRoleCodes"
        label={detailLabel('additionalRoleCodes')}
        mode="multiple"
        placeholder="Only if it has more than one role"
        options={roles
          .filter(({ id, code }) => id !== seen.primaryRoleId && code !== centralRoleCode)
          .map(({ code, name, summary }) => ({ value: code, label: summary ? `${name}: ${summary}` : name }))}
      />
      <ProFormSelect
        name="tags"
        label={detailLabel('tags')}
        mode="tags"
        placeholder="Type a tag and press Enter"
        options={suggestions.tags}
      />
      <ProFormSwitch name="alwaysOn" label={detailLabel('alwaysOn')} />
      <ProFormSwitch
        name="acceptsNewServices"
        label={detailLabel('acceptsNewServices')}
        extra="Told to AI agents as a fact. Fleet itself does nothing with it."
      />
      <ProFormTextArea
        name="placementNotes"
        label={detailLabel('placementNotes')}
        placeholder="Rules for what may run here, such as: Keep free for client work"
      />
      <ProFormTextArea
        name="notes"
        label={detailLabel('notes')}
        placeholder="Markdown"
        fieldProps={{ autoSize: { minRows: 3 } }}
      />

      <Divider titlePlacement="start">Provider and costs</Divider>
      <Form.Item name="providerName" label={detailLabel('providerName')}>
        <AutoComplete
          allowClear
          placeholder="Type a name"
          showSearch={{
            filterOption: (text, option) => Boolean(option?.value.toLowerCase().includes(text.toLowerCase())),
          }}
          options={suggestions.providers.map((value) => ({ value }))}
        />
      </Form.Item>
      <ProFormText
        name="productName"
        label={detailLabel('productName')}
        placeholder="Exactly as the provider writes it"
      />
      <ProFormText name="providerLabel" label={detailLabel('providerLabel')} placeholder="What it is called there" />
      <ProFormText name="consoleUrl" label={detailLabel('consoleUrl')} placeholder="https://" />
      <ProFormMoney name="price" label={detailLabel('priceCents')} locale="en-US" min={0} placeholder="In US dollars" />
      <ProFormDigit
        name="termMonths"
        label={detailLabel('termMonths')}
        min={1}
        fieldProps={{ precision: 0, suffix: 'months' }}
        placeholder="1, 12 or 24"
      />
      <ProFormDatePicker name="renewalDate" label={detailLabel('renewalDate')} placeholder="Unknown" width="md" />

      <Divider titlePlacement="start">Network</Divider>
      <ProFormDigit
        name="networkGbps"
        label={detailLabel('networkGbps')}
        min={0}
        fieldProps={{ suffix: 'Gbit/s' }}
        placeholder="As advertised"
      />
      <ProFormSwitch name="trafficUnmetered" label={detailLabel('trafficUnmetered')} />
      <ProFormDependency name={['trafficUnmetered']}>
        {({ trafficUnmetered }: FormValues) => (
          <ProFormDigit
            name="trafficAllowanceTb"
            label={detailLabel('trafficAllowanceTb')}
            min={0}
            disabled={trafficUnmetered}
            fieldProps={{ suffix: 'TB a month' }}
            placeholder="Unknown"
          />
        )}
      </ProFormDependency>
      <ProFormDigit
        name="trafficResetDay"
        label={detailLabel('trafficResetDay')}
        min={1}
        max={31}
        fieldProps={{ precision: 0 }}
        placeholder="Unknown. Fleet then uses calendar months"
      />
      <ProFormSelect
        name="trafficCounting"
        label={detailLabel('trafficCounting')}
        allowClear={false}
        options={trafficCountingMethods.map((method) => ({ value: method, label: trafficCountingLabels[method] }))}
      />
    </DrawerForm>
  );
}
