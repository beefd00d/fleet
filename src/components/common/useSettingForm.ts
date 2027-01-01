import { deepEqual } from '@tanstack/react-router';
import { Form } from 'antd';
import { useEffect, useState } from 'react';
import type { ChangeResult, FormChange } from '../../shared';
import { useHeldPage } from '../connection/heldPage';
import { useChange } from './useChange';

export interface SettingFormOptions<Value, Typed> {
  saved: Value;
  /** What the fields hold for a value. */
  toTyped: (value: Value) => Typed;
  save: (change: FormChange<Value>) => Promise<ChangeResult>;
  success?: string;
}

/** The form of a saved setting. Nothing is saved before Save, which is for a form that differs from what it was filled from. */
export function useSettingForm<Value, Typed extends object>({
  saved,
  toTyped,
  save,
  success = 'Saved',
}: SettingFormOptions<Value, Typed>) {
  const [form] = Form.useForm<Typed>();
  const [seen, setSeen] = useState(saved);
  /** The last answer of the server that the fields were filled from. */
  const [followed, setFollowed] = useState(saved);
  const [isSaving, setIsSaving] = useState(false);
  const change = useChange();
  // Undefined until the scripts of the page run.
  const typed = Form.useWatch([], form) as Typed | undefined;
  const isChanged = typed !== undefined && !deepEqual(typed, toTyped(seen));
  useHeldPage(isChanged);

  // Follows what is saved, but never throws away what the owner is typing. While it saves, the old value can be typed again.
  if (!isSaving && !deepEqual(saved, followed) && (!isChanged || deepEqual(typed, toTyped(saved)))) {
    setSeen(saved);
    setFollowed(saved);
  }
  useEffect(() => form.setFieldsValue(toTyped(followed)), [form, followed, toTyped]);

  const submit = async (submitted: Typed, value: Value) => {
    setIsSaving(true);
    if (await change(() => save({ seen, value }), success)) {
      setSeen(value);
      // What was typed can look different, such as 090. What was typed since the button was pressed stays.
      if (deepEqual(form.getFieldsValue(), submitted)) {
        form.setFieldsValue(toTyped(value));
      }
    }
    setIsSaving(false);
  };
  return { form, isChanged, isSaving, submit };
}
