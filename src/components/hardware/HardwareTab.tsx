import { useSuspenseQuery } from '@tanstack/react-query';
import { Alert, Button, Empty, Typography } from 'antd';
import type { ReactNode } from 'react';
import { hardwareQuery, readHardwareNow } from '../../functions/hardware';
import type { MachineHardware } from '../../server/hardware/describeHardware';
import { CheckItem } from '../checks/CheckItem';
import { Command } from '../common/Command';
import { useChange } from '../common/useChange';
import { GuideLink } from '../guides/GuideLink';
import { guideLinks } from '../guides/guideLinks';
import { useToast } from '../notifications/useToast';
import { HealthDiskList } from './HealthDiskList';

const secondsToRead = 8;

/** The health of the disks, arrays, filesystems and memory of a machine, and what nobody can see there. */
export function HardwareTab({ machineId }: { machineId: string }) {
  const { data: hardware } = useSuspenseQuery(hardwareQuery(machineId));
  if (!hardware) return null;
  const { owner, unseen, checks, disks, kernelReadAt, healthReadAt, providerMessage, isWatchedOnly, skipReason } =
    hardware;
  const lastRead = [kernelReadAt && `Errors read ${kernelReadAt}`, healthReadAt && `Disks read ${healthReadAt}`].filter(
    Boolean,
  );
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        {hardware.canRead && <ReadNowButton machineId={machineId} isReading={hardware.isReading} />}
        {lastRead.length > 0 && <span className="text-text-secondary">{lastRead.join('. ')}</span>}
      </div>
      {skipReason && (
        <Alert type="warning" showIcon title="The last hardware check was skipped" description={skipReason} />
      )}
      {owner && <Alert type="info" showIcon title={owner.title} description={owner.text} />}
      {lastRead.length === 0 && <Empty description="Fleet has not checked the hardware of this machine yet" />}
      {checks.length > 0 && (
        <Part title="Needs attention">
          <p className="mt-0 mb-2">
            Check your backup before you do anything else.{' '}
            <GuideLink to={guideLinks.failingHardware}>What to do when hardware fails</GuideLink>
          </p>
          <ul className="m-0 list-none p-0">
            {checks.map((check) => (
              <CheckItem key={check.key} check={check} />
            ))}
          </ul>
        </Part>
      )}
      {providerMessage && (
        <Part title="Message for the provider">
          <p className="mt-0 mb-2 text-text-secondary">
            Fleet does not send this message. Read it, copy it and send it yourself. It contains the disks&apos; serial
            numbers.
          </p>
          <Typography.Paragraph
            copyable={{ text: providerMessage }}
            className="mb-0 rounded-lg border border-border p-3 wrap-anywhere whitespace-pre-wrap"
          >
            {providerMessage}
          </Typography.Paragraph>
        </Part>
      )}
      {disks.length > 0 && !owner && (
        <Part title="Disks">
          <HealthDiskList disks={disks} />
        </Part>
      )}
      <Facts hardware={hardware} />
      {hardware.testCommands.length > 0 && (
        <Part title="Test the disks yourself">
          <p className="mt-0 mb-2">
            Fleet changes nothing on the Fleet host, so it starts no self-tests here. Run one command at a time, and
            wait for each test to finish before you start the next. The results appear here a day later.
          </p>
          {hardware.testCommands.map((text) => (
            <Command key={text} where="On this machine" text={text} />
          ))}
        </Part>
      )}
      {isWatchedOnly && !owner && disks.length > 0 && (
        <p className="m-0 text-text-secondary">
          Fleet only monitors this machine, so it does not start self-tests on its disks.
        </p>
      )}
      {unseen.length > 0 && (
        <Part title="What Fleet cannot check here">
          <ul className="m-0 pl-5">
            {unseen.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        </Part>
      )}
    </div>
  );
}

function ReadNowButton({ machineId, isReading }: { machineId: string; isReading: boolean }) {
  const change = useChange();
  const toast = useToast();
  const read = async () => {
    const result = await change(() => readHardwareNow({ data: { machineId } }));
    if (result) toast.longSuccess(result.message, secondsToRead);
  };
  return (
    <Button loading={isReading} onClick={() => void read()}>
      Check now
    </Button>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h3 className="mt-0 mb-2 text-base font-semibold">{title}</h3>
      {children}
    </section>
  );
}

function Facts({ hardware }: { hardware: MachineHardware }) {
  const { arrays, filesystems, scrubs, memory, temperatures } = hardware;
  const groups = [
    { title: 'Arrays', rows: arrays.map(({ name, level, text }) => [level ? `${name} (${level})` : name, text]) },
    { title: 'Filesystems', rows: filesystems.map(({ name, type, text }) => [`${name} (${type})`, text]) },
    { title: 'Data verification', rows: scrubs.map(({ name, type, text }) => [`${name} (${type})`, text]) },
    { title: 'Memory', rows: memory ? [['Errors', memory]] : [] },
    { title: 'Temperatures', rows: temperatures.map(({ name, value }) => [name, value]) },
  ].filter(({ rows }) => rows.length > 0);
  if (groups.length === 0) return null;
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      {groups.map(({ title, rows }) => (
        <Part key={title} title={title}>
          <dl className="m-0 flex flex-col gap-1">
            {rows.map(([name, text], index) => (
              // Two sensors can have the same name.
              <div key={`${index} ${name}`} className="flex flex-wrap gap-x-3 wrap-anywhere">
                <dt>{name}</dt>
                <dd className="m-0 text-text-secondary">{text}</dd>
              </div>
            ))}
          </dl>
        </Part>
      ))}
    </div>
  );
}
