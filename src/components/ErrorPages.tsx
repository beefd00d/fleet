import { Link, type ErrorComponentProps } from '@tanstack/react-router';
import { Button, Result } from 'antd';
import { useEffect } from 'react';
import { describeFailure, isMissingFile, reloadForMissingFile, useConnection } from './connection/connection';

export function ErrorPage({ error }: ErrorComponentProps) {
  const { isAway, otherBuild } = useConnection();
  useEffect(() => {
    if (isMissingFile(error)) void reloadForMissingFile(error);
  }, [error]);
  const isWaiting = isAway || otherBuild !== null;
  return (
    <Result
      status={isWaiting ? 'info' : 'error'}
      title={isWaiting ? 'This page is waiting for Fleet' : 'This page could not be loaded'}
      subTitle={isWaiting ? 'It loads again by itself.' : describeFailure(error)}
      extra={<Button onClick={() => window.location.reload()}>Load it again</Button>}
    />
  );
}

export function NotFoundPage() {
  return <Result status="404" title="There is no such page" extra={<Link to="/">Go to the dashboard</Link>} />;
}
