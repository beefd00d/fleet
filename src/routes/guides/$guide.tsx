import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute, Link, notFound } from '@tanstack/react-router';
import { Card } from 'antd';
import { findGuide } from '../../components/guides/guides';
import { GuideText } from '../../components/guides/GuideText';

export const Route = createFileRoute('/guides/$guide')({
  loader: ({ params }) => {
    if (!findGuide(params.guide)) throw notFound();
  },
  component: GuidePage,
});

function GuidePage() {
  const guide = findGuide(Route.useParams().guide);
  if (!guide) return null;
  return (
    <PageContainer title={guide.title} content={<Link to="/guides">All guides</Link>}>
      <Card className="max-w-4xl">
        <GuideText
          guide={guide}
          renderLink={({ guide: name, heading }, text) => (
            <Link to="/guides/$guide" params={{ guide: name }} {...(heading && { hash: heading })}>
              {text}
            </Link>
          )}
        />
      </Card>
    </PageContainer>
  );
}
