import { App } from 'antd';

/** The extra question before a change that can stop email. */
export function useConfirmEmail() {
  const { modal } = App.useApp();
  return () =>
    modal.confirm({
      title: 'This record is used for email',
      content:
        'A mistake here stops email for this domain, and messages sent to you can be lost. Change it only if your email provider told you to.',
      okText: 'Change it anyway',
      okButtonProps: { danger: true },
    });
}
