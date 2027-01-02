import { Button, Form, Input } from 'antd';
import { useState } from 'react';
import { replaceReservedNames } from '../../functions/general';
import { formatReservedNames, parseReservedNames } from '../../shared';
import { useChange } from '../common/useChange';

const linesShown = 5;

/** Names of machines that are not in Fleet. Fleet never gives them to a new one. */
export function ReservedNamesForm({ saved }: { saved: string }) {
  const [seen, setSeen] = useState(saved);
  const [text, setText] = useState(saved);
  const [isSaving, setIsSaving] = useState(false);
  const change = useChange();
  const { names, problems } = parseReservedNames(text);
  // Follows the saved list, but never throws away what the owner is typing.
  if (saved !== seen && (text === seen || formatReservedNames(names) === saved)) {
    setSeen(saved);
    setText(saved);
  }
  const save = async () => {
    setIsSaving(true);
    if (await change(() => replaceReservedNames({ data: { text, seen } }), 'Saved')) {
      const entered = formatReservedNames(names);
      setSeen(entered);
      setText((current) => (current === text ? entered : current));
    }
    setIsSaving(false);
  };
  return (
    <Form layout="vertical" onFinish={() => void save()}>
      <p className="mb-4">
        Do you already have machines with names? Enter the names here so Fleet never gives them to a new machine. This
        does not add the machines to Fleet.
      </p>
      <Form.Item
        label="One name per line"
        htmlFor="reserved-names"
        validateStatus={problems.length > 0 ? 'error' : ''}
        help={problems[0]}
        extra="Add the identifier after the name if there is one, for example: copper app01.nyc"
      >
        <Input.TextArea
          id="reserved-names"
          // The height before scripts run, which is all that `autoSize` leaves out.
          rows={Math.max(linesShown, text.split('\n').length)}
          autoSize={{ minRows: linesShown }}
          autoCapitalize="none"
          spellCheck={false}
          className="font-mono"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      </Form.Item>
      <Button type="primary" htmlType="submit" loading={isSaving} disabled={problems.length > 0 || text === saved}>
        Save
      </Button>
    </Form>
  );
}
