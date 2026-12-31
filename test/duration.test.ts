import { describe, expect, it } from 'vitest';
import { formatDuration, parseDuration, parseDurationOrThrow } from '../src/duration';

describe('parseDuration', () => {
  it('parses numeric millisecond inputs', () => {
    expect(parseDuration(0)).toBe(0);
    expect(parseDuration(250)).toBe(250);
    expect(parseDuration(1500.5)).toBe(1500.5);
  });

  it('parses single-unit and Go-style compound durations', () => {
    expect(parseDuration('250ms')).toBe(250);
    expect(parseDuration('1s')).toBe(1000);
    expect(parseDuration('6m0s')).toBe(360_000);
    expect(parseDuration('1h2m3.5s')).toBe(3_723_500);
    expect(parseDuration('2d 4h')).toBe(187_200_000);
    expect(parseDuration('500us')).toBeCloseTo(0.5);
    expect(parseDuration('500µs')).toBeCloseTo(0.5);
    expect(parseDuration('0')).toBe(0);
    expect(parseDuration('0s')).toBe(0);
  });

  it('supports verbose human units and case-insensitivity', () => {
    expect(parseDuration('2 minutes 30 seconds')).toBe(150_000);
    expect(parseDuration('1 HR 5 MIN')).toBe(3_900_000);
    expect(parseDuration('3 DAYS')).toBe(259_200_000);
  });

  it('returns undefined for invalid or negative inputs', () => {
    expect(parseDuration('')).toBeUndefined();
    expect(parseDuration('   ')).toBeUndefined();
    expect(parseDuration(-100)).toBeUndefined();
    expect(parseDuration(Number.NaN)).toBeUndefined();
    expect(parseDuration(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(parseDuration('-5s')).toBeUndefined();
    expect(parseDuration('42')).toBeUndefined();
    expect(parseDuration('10x')).toBeUndefined();
    expect(parseDuration('1h bogus 2m')).toBeUndefined();
    expect(parseDuration('5s trailing')).toBeUndefined();
  });
});

describe('parseDurationOrThrow', () => {
  it('returns parsed ms or throws TypeError', () => {
    expect(parseDurationOrThrow('1m30s')).toBe(90_000);
    expect(() => parseDurationOrThrow('bad')).toThrow(TypeError);
    expect(() => parseDurationOrThrow(-1)).toThrow(TypeError);
  });
});

describe('formatDuration', () => {
  it('formats durations concisely', () => {
    expect(formatDuration(0)).toBe('0ms');
    expect(formatDuration(-50)).toBe('0ms');
    expect(formatDuration(Number.NaN)).toBe('0ms');
    expect(formatDuration(250)).toBe('250ms');
    expect(formatDuration(1000)).toBe('1s');
    expect(formatDuration(1500)).toBe('1.5s');
    expect(formatDuration(42_000)).toBe('42s');
    expect(formatDuration(120_000)).toBe('2m');
    expect(formatDuration(135_000)).toBe('2m 15s');
    expect(formatDuration(3_600_000)).toBe('1h');
    expect(formatDuration(3_900_000)).toBe('1h 5m');
    expect(formatDuration(86_400_000)).toBe('1d');
    expect(formatDuration(187_200_000)).toBe('2d 4h');
  });
});
