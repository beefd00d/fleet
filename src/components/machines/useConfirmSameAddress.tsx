import { App } from 'antd';
import { fetchSameAddress } from '../../functions/machines';

/** Asks before a machine gets a private address that another one has. It is right when they are in different networks. */
export function useConfirmSameAddress() {
  const { modal } = App.useApp();
  return async (address: string, machineId: string | null): Promise<boolean> => {
    // Only a warning, so a check that fails keeps nobody from going on.
    const others = await fetchSameAddress({ data: { address, machineId } }).catch(() => []);
    if (others.length === 0) return true;
    const names = others.join(' and ');
    return modal.confirm({
      title: `${names} also ${others.length === 1 ? 'has' : 'have'} the address ${address}`,
      content:
        'That is fine if they are in different networks, because private addresses are reused between networks. ' +
        'In the same network only one machine can have it, so check for a typo.',
      okText: 'Use it anyway',
      cancelText: 'Change the address',
    });
  };
}
