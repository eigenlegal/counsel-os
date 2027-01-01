import { describe, expect, test } from 'bun:test';
import {
  datesInText,
  GroundingLedger,
  quoteStatesDate,
  quoteStatesDayCount,
  quoteStatesHours,
  quoteStatesNetDays,
  quoteStatesPercent,
  quoteStatesUsd,
  quoteStatesYears,
} from './grounding';
import type { ExtractedNoticeWindow } from '../semantic-extractor';

describe('dates stated in a quote', () => {
  test('matches the same calendar date in each supported format', () => {
    for (const quote of [
      'expires on 2027-03-01.',
      'expires March 1, 2027',
      'expires Mar. 1st, 2027',
      'expires 1 March 2027',
      'made this 1st day of March, 2027',
      'expires 03/01/2027',
      'expires March\n1, 2027',
    ]) {
      expect(quoteStatesDate(quote, '2027-03-01'), quote).toBe(true);
      expect(quoteStatesDate(quote, 'March 1, 2027'), quote).toBe(true);
      expect(quoteStatesDate(quote, '2027-03-02'), quote).toBe(false);
    }
  });

  test('does not match part of a longer number, an incomplete date, or an invalid date', () => {
    expect(quoteStatesDate('ref 12027-03-011', '2027-03-01')).toBe(false);
    expect(quoteStatesDate('expires in March 2027', '2027-03-01')).toBe(false);
    expect(datesInText('2027-02-30 and 13/45/2027')).toEqual([]);
    expect(quoteStatesDate('filed 2021.', '2021')).toBe(true);
    expect(quoteStatesDate('invoice 120215', '2021')).toBe(false);
  });
});

describe('quantities stated in a quote', () => {
  test('binds a number to its unit, in digits or in words', () => {
    const cases: Array<[(q: string, v: number) => boolean, string, number, boolean]> = [
      [quoteStatesNetDays, 'payable Net 45', 45, true],
      [quoteStatesNetDays, 'payable net forty-five (45) days', 45, true],
      [quoteStatesNetDays, 'within 30 days of receipt', 30, true],
      [quoteStatesNetDays, 'Section 30. Payment is due promptly.', 30, false],
      [quoteStatesNetDays, 'within 30 business days', 30, false],
      [quoteStatesYears, 'survives three (3) years', 3, true],
      [quoteStatesYears, 'survives 36 months', 3, true],
      [quoteStatesYears, 'survives three (5) years', 3, false],
      [quoteStatesYears, 'survives three (5) years', 5, false],
      [quoteStatesHours, 'within seventy-two (72) hours', 72, true],
      [quoteStatesHours, 'within 72-hour window', 72, true],
      [quoteStatesHours, 'within 3 days', 72, true],
      [quoteStatesHours, 'within three business days', 72, false],
      [quoteStatesHours, 'within 15 days', 48, false],
      [quoteStatesDayCount, 'three months after termination', 90, true],
      [quoteStatesDayCount, 'three months after termination', 120, false],
      [quoteStatesPercent, 'one hundred fifty percent (150%) of rent', 150, true],
      [quoteStatesPercent, 'twice the monthly rent', 200, true],
      [quoteStatesPercent, '1 1/2 times the monthly rent', 200, false],
      [quoteStatesPercent, '2.5x rent', 250, true],
      [quoteStatesUsd, 'limit of $300,000', 300_000, true],
      [quoteStatesUsd, 'limit of $1 million', 1_000_000, true],
      [quoteStatesUsd, 'limit of $500k', 500_000, true],
      [quoteStatesUsd, 'Personal Liability 300,000', 300_000, true],
      [quoteStatesUsd, 'one hundred thousand dollars', 100_000, true],
      [quoteStatesUsd, 'Policy No. 300000', 300_000, false],
      [quoteStatesUsd, 'limits 100/300/50', 300, false],
    ];
    for (const [check, quote, value, expected] of cases) {
      expect(check(quote, value), `${quote} => ${value}`).toBe(expected);
    }
  });

  test('does not read the parts of a calendar date as a quantity', () => {
    expect(quoteStatesNetDays('dated 2026-07-30 days later', 30)).toBe(false);
  });
});

describe('GroundingLedger', () => {
  const doc = {
    factId: 'fact:doc:1',
    sourceUri: 'matters/m/a.md',
    label: 'a.md',
    content: 'Vendor accepts unlimited liability. Notice is 190 days or ten (10) business days. Opt out thirty (60) days before. Cap: $1,100,000.',
  };
  const cite = (quote: string) => ({ factId: doc.factId, sourceUri: doc.sourceUri, quote });
  const win = (over: Partial<ExtractedNoticeWindow>): ExtractedNoticeWindow => ({
    value: 10,
    unit: 'days',
    isBusinessDays: false,
    appliesTo: 'renewal_opt_out',
    obligatedParty: 'mutual',
    ambiguousOrConflicting: false,
    citation: cite('ten (10) business days'),
    ...over,
  });

  test('rejects a quote that cuts a word or a number', () => {
    const ledger = new GroundingLedger([doc]);
    expect(ledger.cite('a', cite('limited liability'))).toBeUndefined();
    expect(ledger.cite('b', cite('90 days'))).toBeUndefined();
    expect(ledger.cite('c', cite('100,000'))).toBeUndefined();
    expect(ledger.cite('d', cite('$1,100'))).toBeUndefined();
    expect(ledger.issues.length).toBe(4);
    expect(ledger.cite('e', cite('unlimited liability'))).toBeDefined();
    expect(ledger.cite('f', cite('$1,100,000'))).toBeDefined();
  });

  test('a notice window must agree with its quote in value, unit, and business days', () => {
    const ledger = new GroundingLedger([doc]);
    const ok = ledger.noticeWindows('w', [win({ isBusinessDays: true })]);
    expect(ok.windows[0]!.ambiguousOrConflicting).toBe(false);
    expect(ledger.issues).toEqual([]);

    const calendar = ledger.noticeWindows('w', [win({})]);
    expect(calendar.windows[0]).toMatchObject({ value: 10, isBusinessDays: true, ambiguousOrConflicting: true });
    expect(ledger.issues.length).toBe(1);

    const noPeriod = ledger.noticeWindows('w', [win({ citation: cite('Vendor accepts unlimited liability.') })]);
    expect(noPeriod).toEqual({ windows: [], unresolved: true });
  });

  test('keeps both periods when the words and the digits disagree', () => {
    const ledger = new GroundingLedger([doc]);
    const { windows } = ledger.noticeWindows('w', [win({ value: 60, citation: cite('thirty (60) days') })]);
    expect(windows.map(w => w.value)).toEqual([30, 60]);
    expect(windows.every(w => w.ambiguousOrConflicting)).toBe(true);
    expect(ledger.issues.length).toBe(1);
  });

  test('bounds each issue and reports an uncited value and an uncited risk', () => {
    const ledger = new GroundingLedger([doc]);
    expect(ledger.number('n', 5, undefined, quoteStatesNetDays)).toBeNull();
    expect(ledger.date('d', '2027-01-01', undefined)).toBeUndefined();
    expect(ledger.risk('r', true, undefined)).toBe(false);
    expect(ledger.risk('r2', false, undefined)).toBe(false);
    ledger.reject('long', 'x'.repeat(5000));
    expect(ledger.issues.length).toBe(4);
    expect(Math.max(...ledger.issues.map(i => i.length))).toBeLessThanOrEqual(400);
  });
});
