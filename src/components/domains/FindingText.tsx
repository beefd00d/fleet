import type { NameFinding, RecordFinding } from '../../shared';
import { findingTexts } from './findings';

export function FindingText({ finding }: { finding: NameFinding | RecordFinding }) {
  return <span className="text-text-secondary">{findingTexts[finding]}</span>;
}
