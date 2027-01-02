import { Checkbox } from 'antd';
import { useState } from 'react';
import type { ShownCheck } from '../../shared';
import { AcceptButton } from './AcceptButton';

/** A list that nobody has confirmed yet. Each line that the owner unticks becomes a finding, which can be fixed. */
export function ReviewList({ check, review }: { check: ShownCheck; review: NonNullable<ShownCheck['review']> }) {
  const [unexpected, setUnexpected] = useState<ReadonlySet<string>>(new Set());
  const toggle = (mark: string, isExpected: boolean) =>
    setUnexpected((marks) => new Set(isExpected ? [...marks].filter((one) => one !== mark) : [...marks, mark]));
  const textsOf = (isExpected: boolean) =>
    review.lines.filter(({ mark }) => unexpected.has(mark) !== isExpected).map(({ text }) => text);
  return (
    <div className="mt-2">
      <div>
        {review.isAfterSetup
          ? 'Fleet did not create these. They were on the machine when its setup finished.'
          : 'Nobody has confirmed this list yet.'}{' '}
        Untick each line that you do not expect. Fleet then reports it as a finding, and offers <strong>Fix it</strong>{' '}
        if it can fix it. Fleet reports any later change.
      </div>
      <ul className="my-2 max-h-72 list-none overflow-y-auto pl-0">
        {review.lines.map(({ text, hint, mark }, index) => (
          // Two of them can read the same.
          <li key={`${index} ${mark}`} className="py-1 wrap-anywhere">
            <Checkbox checked={!unexpected.has(mark)} onChange={({ target }) => toggle(mark, target.checked)}>
              {text}
            </Checkbox>
            {hint && <div className="pl-6 text-text-secondary">{hint}</div>}
          </li>
        ))}
      </ul>
      <AcceptButton
        check={check}
        lines={textsOf(true)}
        marks={[review.mark]}
        unexpected={{ lines: textsOf(false), marks: [...unexpected] }}
        label={unexpected.size > 0 ? 'Save review' : 'This is expected'}
      />
    </div>
  );
}
