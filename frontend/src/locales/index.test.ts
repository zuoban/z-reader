import { expect, it } from 'vitest';
import english from './en.json';

it('keeps every translation nonempty and preserves interpolation arguments', () => {
  const placeholders = (value: string) => (value.match(/\{\d+\}/g) ?? []).sort();
  for (const [source, translation] of Object.entries(english)) {
    expect(translation.trim(), source).not.toBe('');
    expect(placeholders(translation), source).toEqual(placeholders(source));
  }
});
