import { Link, useRouter } from '@tanstack/react-router';
import { Button, Result } from 'antd';

export function ErrorPage() {
  const router = useRouter();
  return (
    <Result
      status="error"
      title="This page could not be loaded"
      subTitle="The reason is in Fleet's log."
      extra={<Button onClick={() => void router.invalidate()}>Try again</Button>}
    />
  );
}

export function NotFoundPage() {
  return <Result status="404" title="There is no such page" extra={<Link to="/">Go to the dashboard</Link>} />;
}
