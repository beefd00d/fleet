import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert, Button, Checkbox, Collapse, Form, Input, InputNumber, Select, Spin, Radio } from 'antd';
import { useState } from 'react';
import {
  previewSetupOfTrueNas,
  readCertificateOfTrueNas,
  setUpTrueNas,
  trueNasLookQuery,
} from '../../../functions/trueNas';
import {
  connectionStateTexts,
  decideConnection,
  findTrueNasLogsProblem,
  findUndecided,
  httpsPort,
  listCandidates,
  listTrueNasChanges,
  pulseKeyName,
  previewTrueNasSetupSchema,
  type TrueNasPlan,
  type TrueNasPreviewStart,
} from '../../../shared';
import { LinkedText } from '../../common/LinkedText';
import { useChange } from '../../common/useChange';
import { GuideLink } from '../../guides/GuideLink';
import { guideLinks } from '../../guides/guideLinks';
import { fieldRule } from '../../integrations/savedKeys';
import { useStartJob } from '../../machineUpdates/useStartJob';

type Place = Pick<TrueNasPreviewStart, 'address' | 'port'>;
type Login = Pick<TrueNasPreviewStart, 'username' | 'apiKey'>;
const { shape } = previewTrueNasSetupSchema;

interface TrueNasSetupProps {
  machineId: string;
  addresses: string[];
  /** Pulse or Fleet reads the system already. */
  isRead: boolean;
}

/** The only place from which Fleet changes a TrueNAS system. */
export function TrueNasSetup({ machineId, addresses, isRead }: TrueNasSetupProps) {
  return (
    <section aria-label="Set up with a temporary key">
      <Collapse
        defaultActiveKey={isRead ? [] : ['setup']}
        items={[
          {
            key: 'setup',
            label: 'Set up with a temporary key',
            children:
              addresses.length === 0 ? (
                <Alert
                  type="info"
                  showIcon
                  title={
                    <>
                      This machine has no IPv4 address yet. Add one on the{' '}
                      <Link to="/machines/$machineId" params={{ machineId }} search={{ tab: 'addresses' }}>
                        Addresses
                      </Link>{' '}
                      tab first
                    </>
                  }
                />
              ) : (
                <Setup machineId={machineId} addresses={addresses} />
              ),
          },
        ]}
      />
    </section>
  );
}

function Setup({ machineId, addresses }: Pick<TrueNasSetupProps, 'machineId' | 'addresses'>) {
  const change = useChange();
  const [place, setPlace] = useState<Place | null>(null);
  const [lookId, setLookId] = useState<string | null>(null);
  const [fingerprint, setFingerprint] = useState<string | null>(null);
  const [isAsking, setIsAsking] = useState(false);
  const readCertificate = async (entered: Place) => {
    setIsAsking(true);
    setFingerprint(null);
    const result = await change(() => readCertificateOfTrueNas({ data: { machineId, ...entered } }));
    setIsAsking(false);
    setPlace(entered);
    setLookId(result?.jobId ?? null);
  };
  return (
    <>
      <p className="mt-0 mb-3">
        Fleet shows every change first and makes none until you agree. It can install the Tailscale app, give Pulse a
        user and a key with read-only access, and have TrueNAS send its logs to the log servers. At the end it deletes
        the temporary key from TrueNAS and verifies that it no longer works.{' '}
        <GuideLink to={guideLinks.trueNasTemporaryKey}>How to create the key</GuideLink>
      </p>
      <Form<Place>
        name="truenas-place"
        layout="vertical"
        initialValues={{ address: addresses[0], port: httpsPort }}
        // What was read before is about another place.
        onValuesChange={() => {
          setLookId(null);
          setFingerprint(null);
        }}
        onFinish={(entered) => void readCertificate(entered)}
      >
        <Form.Item name="address" label="Address" rules={[fieldRule(shape.address)]}>
          <Select options={addresses.map((address) => ({ value: address, label: address }))} />
        </Form.Item>
        <Form.Item
          name="port"
          label="Port"
          extra="The HTTPS port of its web interface."
          validateTrigger="onBlur"
          rules={[fieldRule(shape.port)]}
        >
          <InputNumber className="w-32" controls={false} />
        </Form.Item>
        <Button htmlType="submit" type={lookId ? 'default' : 'primary'} loading={isAsking}>
          Read the certificate
        </Button>
      </Form>
      {lookId && !fingerprint && <Certificate jobId={lookId} onConfirm={setFingerprint} />}
      {place && fingerprint && <KeyAndPreview machineId={machineId} place={place} fingerprint={fingerprint} />}
    </>
  );
}

function Looking({ text }: { text: string }) {
  return (
    <div className="mt-4 flex items-center gap-2 text-text-secondary" aria-live="polite">
      <Spin size="small" /> {text}
    </div>
  );
}

function Certificate({ jobId, onConfirm }: { jobId: string; onConfirm: (fingerprint: string) => void }) {
  const { data: look = { state: 'looking' } } = useQuery(trueNasLookQuery(jobId));
  if (look.state === 'looking') return <Looking text="Reading the certificate" />;
  if (look.state !== 'certificate') {
    const problem = look.state === 'failed' ? look.problem : 'Start again';
    return (
      <Alert
        className="mt-4"
        type="error"
        showIcon
        title="Fleet could not read the certificate"
        description={<LinkedText text={problem} />}
      />
    );
  }
  return (
    <Alert
      className="mt-4"
      type="warning"
      showIcon
      title="Is this the certificate of your TrueNAS system?"
      description={
        <>
          <p className="mt-0 mb-1">Its fingerprint (SHA-256):</p>
          <code className="mb-2 block break-all">{look.fingerprint}</code>
          <p className="mt-0 mb-2">
            Fleet only sends the temporary key to the system that has this certificate.{' '}
            <GuideLink to={guideLinks.trueNasCertificate}>Where to find the fingerprint</GuideLink>
          </p>
          <Button type="primary" onClick={() => onConfirm(look.fingerprint)}>
            The fingerprint matches
          </Button>
        </>
      }
    />
  );
}

interface KeyAndPreviewProps {
  machineId: string;
  place: Place;
  fingerprint: string;
}

/** The key stays in this form between the look and the setup, because Fleet erases its copy after each. */
function KeyAndPreview({ machineId, place, fingerprint }: KeyAndPreviewProps) {
  const [form] = Form.useForm<Login>();
  const change = useChange();
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [isAsking, setIsAsking] = useState(false);
  const preview = async (login: Login) => {
    setIsAsking(true);
    const result = await change(() => previewSetupOfTrueNas({ data: { machineId, ...place, ...login, fingerprint } }));
    setIsAsking(false);
    setPreviewId(result?.jobId ?? null);
  };
  return (
    <>
      <Form
        className="mt-4!"
        form={form}
        name="truenas-temporary-key"
        layout="vertical"
        onValuesChange={() => setPreviewId(null)}
        onFinish={(login) => void preview(login)}
      >
        <Form.Item
          name="username"
          label="Administrator"
          extra="The TrueNAS user that the temporary key belongs to."
          validateTrigger="onBlur"
          rules={[fieldRule(shape.username)]}
        >
          <Input autoComplete="off" autoCapitalize="none" />
        </Form.Item>
        <Form.Item
          name="apiKey"
          label="Temporary key"
          extra="Fleet deletes this key from TrueNAS at the end, so use a key that nothing else needs."
          validateTrigger="onBlur"
          rules={[fieldRule(shape.apiKey)]}
        >
          <Input.Password autoComplete="new-password" visibilityToggle={false} />
        </Form.Item>
        <Button htmlType="submit" type={previewId ? 'default' : 'primary'} loading={isAsking}>
          Show what Fleet would change
        </Button>
      </Form>
      {previewId && <Preview jobId={previewId} readKey={() => form.getFieldsValue().apiKey} />}
    </>
  );
}

function Preview({ jobId, readKey }: { jobId: string; readKey: () => string }) {
  const { data: look = { state: 'looking' } } = useQuery(trueNasLookQuery(jobId));
  if (look.state === 'looking') return <Looking text="Checking TrueNAS and Pulse. Nothing has been changed yet" />;
  if (look.state === 'plan')
    return <Approval jobId={jobId} shown={look.plan} temporaryKey={look.temporaryKey} readKey={readKey} />;
  const problem = look.state === 'failed' ? look.problem : 'Start again';
  return (
    <Alert
      className="mt-4"
      type="error"
      showIcon
      title="Nothing was changed"
      description={
        <>
          <p className="m-0 wrap-anywhere">
            <LinkedText text={problem} />.
          </p>
          {look.state === 'failed' && look.temporaryKey && (
            <p className="mt-2 mb-0 wrap-anywhere">{look.temporaryKey}.</p>
          )}
        </>
      }
    />
  );
}

/** No ID of Pulse is empty. */
const noConnection = '';

interface ApprovalProps {
  jobId: string;
  shown: TrueNasPlan;
  temporaryKey: string;
  readKey: () => string;
}

function Approval({ jobId, shown, temporaryKey, readKey }: ApprovalProps) {
  const [withoutTailscale, setWithoutTailscale] = useState(false);
  const [replacedConnectionId, setReplacedConnectionId] = useState<string | null>(null);
  const { isStarting, start } = useStartJob();
  const plan = decideConnection(shown, replacedConnectionId);
  const { tailscale, problems, notes } = plan;
  const changes = listTrueNasChanges(plan, { withoutTailscale });
  const logsProblem = findTrueNasLogsProblem(plan, { withoutTailscale });
  const isBlocked =
    problems.length > 0 || findUndecided(plan) !== null || (tailscale.action === 'blocked' && !withoutTailscale);
  const allNotes = [
    ...notes,
    ...(tailscale.action === 'install' && !withoutTailscale
      ? [
          "The app gets a Tailscale auth key that works once and expires after 15 minutes. TrueNAS keeps it in the app's settings",
        ]
      : []),
  ];
  return (
    <section className="mt-4" aria-label="What Fleet would change">
      {problems.length > 0 && (
        <Alert
          className="mb-3"
          type="error"
          showIcon
          title="Fleet cannot set it up right now"
          description={
            <>
              <p className="mt-0 mb-2 wrap-anywhere">
                <LinkedText text={problems.join('. ')} />.
              </p>
              <p className="m-0">{temporaryKey}.</p>
            </>
          }
        />
      )}
      {tailscale.action === 'blocked' && (
        <Alert
          className="mb-3"
          type="warning"
          showIcon
          title="Fleet cannot install the Tailscale app"
          description={
            <>
              <p className="mt-0 mb-2 wrap-anywhere">
                <LinkedText text={tailscale.problem} />.
              </p>
              <GuideLink to={guideLinks.trueNasTailscale}>How to install it manually</GuideLink>
            </>
          }
        />
      )}
      {tailscale.action !== 'none' && (
        <Checkbox
          className="mb-3!"
          checked={withoutTailscale}
          onChange={({ target }) => setWithoutTailscale(target.checked)}
        >
          Continue without the Tailscale app
        </Checkbox>
      )}
      {shown.unsure.length > 0 && shown.pulse.action !== 'none' && (
        <ConnectionChoice plan={shown} chosenId={replacedConnectionId} onChoose={setReplacedConnectionId} />
      )}
      {logsProblem && (
        <Alert
          className="mb-3"
          type="info"
          showIcon
          title="Not every log server receives TrueNAS logs"
          description={
            <>
              <p className="mt-0 mb-2 wrap-anywhere">{logsProblem}.</p>
              <GuideLink to={guideLinks.trueNasLogs}>How to send them manually</GuideLink>
            </>
          }
        />
      )}
      <p className="mt-0 mb-2">
        {changes.length > 0 ? 'Fleet makes only these changes:' : 'Everything is already in place.'}
      </p>
      <ol className="mt-0 mb-3 list-decimal ps-5">
        {changes.map((text) => (
          <li key={text} className="wrap-anywhere">
            {text}
          </li>
        ))}
        <li>In TrueNAS: deletes the temporary key, then tries to log in with it, which must fail</li>
      </ol>
      {allNotes.map((text) => (
        <p key={text} className="mt-0 mb-2 wrap-anywhere text-text-secondary">
          {text}.
        </p>
      ))}
      <Button
        type="primary"
        danger
        disabled={isBlocked}
        loading={isStarting}
        onClick={() =>
          void start(() =>
            setUpTrueNas({ data: { previewJobId: jobId, apiKey: readKey(), withoutTailscale, replacedConnectionId } }),
          )
        }
      >
        {changes.length > 0 ? 'Make these changes' : 'Delete the temporary key'}
      </Button>
    </section>
  );
}

interface ConnectionChoiceProps {
  plan: TrueNasPlan;
  chosenId: string | null;
  onChoose: (id: string | null) => void;
}

/** For connections of Pulse that Fleet cannot tell apart from this system. */
function ConnectionChoice({ plan, chosenId, onChoose }: ConnectionChoiceProps) {
  const undecided = findUndecided(plan);
  const [recognised] = plan.pulse.action === 'update' ? [plan.pulse] : [];
  const assumed = recognised?.id ?? noConnection;
  return (
    <Alert
      className="mb-3"
      type="warning"
      showIcon
      title="Does Pulse already have this system?"
      description={
        <>
          <p className="mt-0 mb-2 wrap-anywhere">
            {undecided ?? 'Fleet cannot tell whether one of these Pulse connections is this system'}. Choose the
            matching one.
            {recognised && ` Fleet recognised "${recognised.name}" by its address.`}
          </p>
          <Radio.Group
            vertical
            aria-label="This system's connection in Pulse"
            value={chosenId ?? (undecided ? undefined : assumed)}
            onChange={({ target }) => onChoose(target.value === noConnection ? null : String(target.value))}
            options={[
              ...listCandidates(plan).map(({ id, name, host, port, state }) => ({
                value: id,
                label: (
                  <span className="wrap-anywhere">
                    {name} at {host}:{port}, {connectionStateTexts[state]}
                  </span>
                ),
              })),
              ...(undecided || recognised ? [] : [{ value: noConnection, label: 'None of these is this system' }]),
            ]}
          />
          {undecided && (
            <p className="mt-2 mb-0">
              If none of these is this system, you can delete the key "{pulseKeyName}" in TrueNAS yourself and check
              again. A connection that uses that key then stops working until you give it a new key in Pulse.
            </p>
          )}
        </>
      }
    />
  );
}
