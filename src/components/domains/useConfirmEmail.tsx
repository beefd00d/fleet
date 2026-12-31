import { App } from 'antd';

/** The extra question before a change that can stop email. */
export function useConfirmEmail() {
  const { modal } = App.useApp();
  return () =>
    modal.confirm({
      title: 'This record is used for email',
      content:
        'A mistake in it stops email for this domain, and messages that others send can be lost. Change it only when your email provider told you to.',
      okText: 'Change it anyway',
      okButtonProps: { danger: true },
    });
}
