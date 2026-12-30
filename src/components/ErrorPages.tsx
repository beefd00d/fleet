import { Link, type ErrorComponentProps } from '@tanstack/react-router';
import { Button, Result } from 'antd';
import { useEffect, useState } from 'react';
import { describeFailure, isMissingFile, reloadWhenFleetAnswers, useConnection } from './connection/connection';

export function ErrorPage({ error }: ErrorComponentProps) {
  const { isAway, otherBuild } = useConnection();
  const [wasAway, setWasAway] = useState(isAway);
  if (isAway && !wasAway) setWasAway(true);
  const isWorthReloading = wasAway || isMissingFile(error);
  useEffect(() => (isWorthReloading ? reloadWhenFleetAnswers(error) : undefined), [isWorthReloading, error]);
  if (isAway) {
    return <Result status="info" title="This page is waiting for Fleet" subTitle="It loads again by itself." />;
  }
  const isUpdated = otherBuild !== null;
  return (
    <Result
      status={isUpdated ? 'info' : 'error'}
      title={isUpdated ? 'Fleet runs another version now' : 'This page could not be loaded'}
      subTitle={isUpdated ? 'This page has to be loaded again.' : describeFailure(error)}
      extra={<Button onClick={() => window.location.reload()}>Load it again</Button>}
    />
  );
}

export function NotFoundPage() {
  return <Result status="404" title="There is no such page" extra={<Link to="/">Go to the dashboard</Link>} />;
}
