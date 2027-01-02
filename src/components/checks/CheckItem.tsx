import { Link } from '@tanstack/react-router';
import { Tag } from 'antd';
import type { ShownCheck, ShownDifference } from '../../shared';
import { LinkedText, MachineOfTexts } from '../common/LinkedText';
import { FixButton } from '../fixes/FixButton';
import { AcceptButton } from './AcceptButton';
import { severityColors, severityLabels, stateLabels } from './checkText';

const describeFound = ({ found }: ShownDifference) => found ?? 'No longer there';
const describeAccepted = ({ found, expected }: ShownDifference) => found ?? `Without: ${expected ?? 'unknown'}`;

/** One check of one machine, with what is not as expected and what the owner can do about it. */
export function CheckItem({ check, isWithMachine = false }: { check: ShownCheck; isWithMachine?: boolean }) {
  const { machineId, machineName, title, state, severity, advice, differences, note, review, unknownSince } = check;
  return (
    <MachineOfTexts value={machineId}>
      <li className="border-0 border-t border-solid border-border py-3 first:border-t-0">
        <div className="flex flex-wrap items-center gap-2">
          {differences.length > 0 ? (
            <Tag color={severityColors[severity]}>{severityLabels[severity]}</Tag>
          ) : (
            <Tag>{stateLabels[state]}</Tag>
          )}
          {isWithMachine && (
            <Link to="/machines/$machineId" params={{ machineId }} search={{ tab: 'checks' }}>
              {machineName}
            </Link>
          )}
          <strong className="min-w-0 wrap-anywhere">{title}</strong>
        </div>
        {advice && (
          <div className="mt-2">
            <LinkedText text={advice} />
          </div>
        )}
        {differences.length > 0 && (
          <ul className="m-0 mt-2 flex list-none flex-col gap-3 p-0">
            {differences.map((difference) => (
              <li key={difference.mark} className="wrap-anywhere">
                <div>
                  Found: <strong>{describeFound(difference)}</strong>
                </div>
                <div>Expected: {difference.expected ?? 'not present'}</div>
                <div className="text-text-secondary">
                  <LinkedText text={difference.meaning} />
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-2">
                  <span className="text-text-secondary">First seen {difference.firstSeenAt}</span>
                  {difference.canFix && <FixButton check={check} mark={difference.mark} />}
                  <AcceptButton check={check} lines={[describeAccepted(difference)]} marks={[difference.mark]} />
                </div>
              </li>
            ))}
          </ul>
        )}
        {differences.length > 1 && (
          <div className="mt-2">
            <AcceptButton
              check={check}
              lines={differences.map(describeAccepted)}
              marks={differences.map(({ mark }) => mark)}
              label={`All ${differences.length} are expected`}
            />
          </div>
        )}
        {review && (
          <div className="mt-2">
            <div>Nobody has confirmed this list yet. Review each line. Fleet reports any later change.</div>
            <ul className="my-2 max-h-72 overflow-y-auto pl-5">
              {review.lines.map((line, index) => (
                // Two of them can read the same.
                <li key={`${index} ${line}`} className="wrap-anywhere">
                  {line}
                </li>
              ))}
            </ul>
            <AcceptButton check={check} lines={review.lines} marks={[review.mark]} />
          </div>
        )}
        {note && (
          <div className="mt-1 wrap-anywhere text-text-secondary">
            <LinkedText text={unknownSince ? `Part of this could not be read since ${unknownSince}: ${note}` : note} />
          </div>
        )}
      </li>
    </MachineOfTexts>
  );
}
