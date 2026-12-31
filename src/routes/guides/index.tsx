import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { GuideList } from '../../components/guides/GuideList';

export const Route = createFileRoute('/guides/')({
  component: () => (
    <PageContainer title="Guides" content="Keep a copy outside Fleet. You need “Locked out” most when Fleet is down.">
      <GuideList />
    </PageContainer>
  ),
});
