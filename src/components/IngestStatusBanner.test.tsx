// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { IngestStatusBanner, ingestWarnings } from './IngestStatusBanner';

const NOW = new Date('2026-12-14T12:00:00Z');
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const healthy = { lastSuccessAt: ago(10), lastFailure: null };

describe('ingestWarnings', () => {
  it('says nothing while updates succeed and the data is fresh', () => {
    expect(ingestWarnings(healthy, ago(10), NOW)).toEqual([]);
  });
  it('says nothing before the very first run', () => {
    expect(ingestWarnings({ lastSuccessAt: null, lastFailure: null }, null, NOW)).toEqual([]);
  });
  it('warns when the listings are older than two hours', () => {
    expect(ingestWarnings(healthy, ago(180), NOW)).toEqual([
      'Listings may be out of date: the last successful update was 3 h ago.',
    ]);
  });
  it('names a failed last run with the first line of its error', () => {
    const status = { lastSuccessAt: ago(40), lastFailure: { startedAt: ago(5), error: 'Database unreachable\n  cause: x' } };
    expect(ingestWarnings(status, ago(40), NOW)).toEqual(['The last data update (5 min ago) failed: Database unreachable']);
  });
  it('says when no update has ever succeeded', () => {
    const status = { lastSuccessAt: null, lastFailure: { startedAt: ago(5), error: 'boom' } };
    expect(ingestWarnings(status, null, NOW)).toEqual([
      'The last data update (5 min ago) failed: boom',
      'No data update has succeeded yet.',
    ]);
  });
});

describe('IngestStatusBanner', () => {
  it('renders nothing when healthy', () => {
    const { container } = render(<IngestStatusBanner status={healthy} lastCheckedAt={ago(10)} now={NOW} />);
    expect(container).toBeEmptyDOMElement();
  });
  it('shows the warnings as a status message', () => {
    render(<IngestStatusBanner status={healthy} lastCheckedAt={ago(180)} now={NOW} />);
    expect(screen.getByRole('status')).toHaveTextContent('Listings may be out of date');
  });
});
