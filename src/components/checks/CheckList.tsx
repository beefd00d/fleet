import { Link } from '@tanstack/react-router';
import { Tag } from 'antd';
import { describeListsToReview, type ShownCheck } from '../../shared';
import { LinkedText, MachineOfTexts } from '../common/LinkedText';
import { CheckItem } from './CheckItem';
import { reviewNames, splitChecks } from './checkText';

/** In the order in which they come. Checks that could not run for the same reason are one entry. */
export function CheckList({
  checks,
  label,
  isWithMachine = false,
}: {
  checks: readonly ShownCheck[];
  label: string;
  isWithMachine?: boolean;
}) {
  const { shown, silent, toReview } = splitChecks(checks);
  return (
    <ul aria-label={label} className="m-0 list-none p-0">
      {shown
        .filter(({ differences }) => differences.length > 0)
        .map((check) => (
          <CheckItem key={`${check.machineId} ${check.key}`} check={check} isWithMachine={isWithMachine} />
        ))}
      {silent.map(({ machineId, machineName, note, unknownSince, isUnknownTooLong, titles }) => (
        <li
          key={`${machineId} ${note}`}
          className="border-0 border-t border-solid border-border py-3 wrap-anywhere first:border-t-0"
        >
          <div className="flex flex-wrap items-center gap-2">
            <Tag color={isUnknownTooLong ? 'orange' : undefined}>{isUnknownTooLong ? 'Warning' : 'Unknown'}</Tag>
            {isWithMachine && (
              <Link to="/machines/$machineId" params={{ machineId }} search={{ tab: 'checks' }}>
                {machineName}
              </Link>
            )}
            <strong>{titles.length === 1 ? titles[0] : `${titles.length} checks could not run`}</strong>
          </div>
          <div className="mt-1">
            Cannot be read since {unknownSince}:{' '}
            <MachineOfTexts value={machineId}>
              <LinkedText text={note} />
            </MachineOfTexts>
          </div>
          {titles.length > 1 && <div className="text-text-secondary">{titles.join(', ')}</div>}
        </li>
      ))}
      {toReview.map((group) => (
        <li key={group.machineId} className="border-0 border-t border-solid border-border py-3 first:border-t-0">
          <details>
            <summary className="cursor-pointer wrap-anywhere">
              <Tag>To review</Tag>{' '}
              {isWithMachine && (
                <>
                  <Link to="/machines/$machineId" params={{ machineId: group.machineId }} search={{ tab: 'checks' }}>
                    {group.machineName}
                  </Link>{' '}
                </>
              )}
              <strong>{describeListsToReview(group.checks.length)}</strong>
              <span className="text-text-secondary">
                : {group.checks.map(({ key }) => reviewNames[key] ?? key).join(', ')}
              </span>
            </summary>
            <ul aria-label="Lists to review" className="m-0 list-none py-0 pr-0 pl-4">
              {group.checks.map((check) => (
                <CheckItem key={check.key} check={check} />
              ))}
            </ul>
          </details>
        </li>
      ))}
      {shown
        .filter(({ differences }) => differences.length === 0)
        .map((check) => (
          <CheckItem key={`${check.machineId} ${check.key}`} check={check} isWithMachine={isWithMachine} />
        ))}
    </ul>
  );
}
