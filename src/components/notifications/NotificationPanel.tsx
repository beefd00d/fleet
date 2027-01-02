import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert, Button, Skeleton, Tag } from 'antd';
import { useRef, useState, type ReactNode } from 'react';
import {
  dismissNotification,
  markNotificationRead,
  markNotificationsRead,
  notificationPanelQuery,
} from '../../functions/notifications';
import type { ChangeResult, NotificationKind, OpenToldFinding, PanelEntry } from '../../shared';
import { severityColors, severityLabels } from '../checks/checkText';
import { LinkedText, MachineOfTexts } from '../common/LinkedText';
import { useChange } from '../common/useChange';
import { FixButton } from '../fixes/FixButton';
import { markSessionRead, useSessionLog, type ToastKind } from './sessionLog';

const sessionEntriesAtFirst = 5;
const findingsShown = 10;

interface Label {
  color?: string;
  text: string;
}
const toastLabels: Readonly<Record<ToastKind, Label>> = {
  success: { color: 'success', text: 'Done' },
  info: { color: 'blue', text: 'Notice' },
  warning: { color: 'orange', text: 'Warning' },
  error: { color: 'red', text: 'Error' },
};
/** For a message without a severity, which is about no finding of a check. */
const kindLabels: Readonly<Record<NotificationKind, Label>> = {
  finding: { color: 'orange', text: 'Problem' },
  recovery: { color: 'success', text: 'Recovery' },
  daily_summary: { text: 'Daily summary' },
  test: { text: 'Test' },
};
const lineOf = ({ check, text }: OpenToldFinding) => `${check.title}: ${text}`;
const labelOf = ({ severity, kind }: PanelEntry): Label =>
  severity ? { color: severityColors[severity], text: severityLabels[severity] } : kindLabels[kind];

/** What this page has said since it was loaded, and below it what Fleet told the owner or would have told. */
export function NotificationPanel() {
  const { data, isError } = useQuery(notificationPanelQuery());
  const change = useChange();
  const panel = useRef<HTMLDivElement>(null);
  // The button that was pressed goes away, and with it the focus of a keyboard.
  const keepFocus = () => panel.current?.focus({ preventScroll: true });
  const save = async (work: () => Promise<ChangeResult>) => {
    if (await change(work)) keepFocus();
  };
  return (
    <div ref={panel} tabIndex={-1} className="flex flex-col gap-6 outline-none">
      <SessionList timeZone={data?.timeZone} onRead={keepFocus} />
      <section>
        <h3 className="mt-0 mb-2 text-base font-semibold">From Fleet</h3>
        {isError && <Alert className="mb-3" type="warning" showIcon title="Fleet does not respond" />}
        {!data && !isError && <Skeleton active />}
        {data?.entries.length === 0 && 'No notifications. New findings, outages and daily summaries will appear here.'}
        <ul aria-label="From Fleet" className="m-0 list-none p-0">
          {data?.entries.map((entry) => (
            <SavedEntry
              key={entry.id}
              entry={entry}
              onRead={() => void save(() => markNotificationRead({ data: { id: entry.id } }))}
              onDismiss={() => void save(() => dismissNotification({ data: { id: entry.id } }))}
            />
          ))}
        </ul>
        {data?.hasMore && (
          <p className="mt-3 mb-0 text-text-secondary">
            Only the newest {data.entries.length} are shown. Older ones appear when you dismiss some.
          </p>
        )}
      </section>
    </div>
  );
}

/**
 * In the title of the panel. Leaves alone what came after the panel was read, so it waits until the panel is there. The panel can know of
 * an unread entry before the bell does.
 */
export function MarkAllRead({ hasUnread }: { hasUnread: boolean }) {
  const { data } = useQuery(notificationPanelQuery());
  const change = useChange();
  const markAll = () => {
    markSessionRead();
    const newest = data?.entries[0];
    if (newest) void change(() => markNotificationsRead({ data: { newestId: newest.id } }));
  };
  return (
    <Button
      size="small"
      disabled={!data || !(hasUnread || data.entries.some(({ isRead }) => !isRead))}
      onClick={markAll}
    >
      Mark all as read
    </Button>
  );
}

function SessionList({ timeZone, onRead }: { timeZone: string | undefined; onRead: () => void }) {
  const entries = useSessionLog();
  const [isWhole, setIsWhole] = useState(false);
  if (entries.length === 0) return null;
  // In the timezone of Fleet, as every other moment on the page. Unknown only while Fleet does not answer.
  const format = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'medium', timeZone });
  return (
    <section>
      <h3 className="mt-0 mb-2 text-base font-semibold">This session</h3>
      <ul aria-label="This session" className="m-0 list-none p-0">
        {entries
          .slice(0, isWhole ? undefined : sessionEntriesAtFirst)
          .map(({ id, kind, text, machineId, at, isRead }) => (
            <Entry
              key={id}
              machineId={machineId}
              label={toastLabels[kind]}
              isRead={isRead}
              title={text}
              details={format.format(at)}
            >
              {!isRead && (
                <Button
                  size="small"
                  onClick={() => {
                    markSessionRead(id);
                    onRead();
                  }}
                >
                  Mark as read
                </Button>
              )}
            </Entry>
          ))}
      </ul>
      {!isWhole && entries.length > sessionEntriesAtFirst && (
        <Button type="link" size="small" className="px-0" onClick={() => setIsWhole(true)}>
          Show all {entries.length}
        </Button>
      )}
    </section>
  );
}

function SavedEntry({ entry, onRead, onDismiss }: { entry: PanelEntry; onRead: () => void; onDismiss: () => void }) {
  const { title, body, at, isRead, machine, isAboutChecks, openFindings } = entry;
  const isOpen = openFindings.length > 0;
  // These are listed below, each with its button.
  const openLines = openFindings.slice(0, findingsShown).map(lineOf);
  const otherLines = body.split('\n').filter((line) => !openLines.includes(line));
  return (
    <Entry
      machineId={machine?.id ?? null}
      label={labelOf(entry)}
      isRead={isRead}
      title={title}
      details={machine ? `${machine.name}, ${at}` : at}
      body={
        <>
          <div className="mt-1 whitespace-pre-line">
            <LinkedText text={otherLines.join('\n')} />
          </div>
          {isOpen && <OpenFindings findings={openFindings} />}
          {isAboutChecks && !isOpen && <div className="mt-1 text-text-secondary">None of this is open any longer.</div>}
        </>
      }
    >
      {machine && (
        <Link
          to="/machines/$machineId"
          params={{ machineId: machine.id }}
          search={{ tab: isAboutChecks ? 'checks' : 'overview' }}
        >
          Open the machine
        </Link>
      )}
      {!isRead && (
        <Button size="small" onClick={onRead}>
          Mark as read
        </Button>
      )}
      {isOpen ? (
        <span className="text-text-secondary">
          Stays here while it is open. Fix it, or mark it as expected on the machine&apos;s page.
        </span>
      ) : (
        <Button size="small" onClick={onDismiss}>
          Dismiss
        </Button>
      )}
    </Entry>
  );
}

function OpenFindings({ findings }: { findings: OpenToldFinding[] }) {
  return (
    <div className="mt-2">
      <strong>Still open</strong>
      <ul aria-label="Still open" className="m-0 flex list-none flex-col gap-2 p-0">
        {findings.slice(0, findingsShown).map((finding) => (
          <li key={`${finding.check.key} ${finding.mark}`} className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0">
              <LinkedText text={lineOf(finding)} />
            </span>
            {finding.canFix && <FixButton check={finding.check} mark={finding.mark} />}
          </li>
        ))}
      </ul>
      {findings.length > findingsShown && (
        <div>And {findings.length - findingsShown} more on the machine&apos;s page</div>
      )}
    </div>
  );
}

interface EntryProps {
  /** The one that the texts are about. */
  machineId: string | null;
  label: Label;
  isRead: boolean;
  title: string;
  /** In small, such as the moment. */
  details: string;
  body?: ReactNode;
  /** The buttons. */
  children: ReactNode;
}

function Entry({ machineId, label: { color, text }, isRead, title, details, body, children }: EntryProps) {
  return (
    <MachineOfTexts value={machineId}>
      <li className="border-0 border-t border-solid border-border py-3 wrap-anywhere first:border-t-0">
        <div className="flex flex-wrap items-center gap-2">
          <Tag color={color} className="me-0">
            {text}
          </Tag>
          {!isRead && (
            <Tag color="blue" className="me-0">
              Unread
            </Tag>
          )}
          <strong className="min-w-0">
            <LinkedText text={title} />
          </strong>
        </div>
        <div className="text-text-secondary">{details}</div>
        {body}
        <div className="mt-2 flex flex-wrap items-center gap-2 empty:hidden">{children}</div>
      </li>
    </MachineOfTexts>
  );
}
