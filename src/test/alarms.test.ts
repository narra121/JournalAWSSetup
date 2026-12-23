import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Every alarm that mails on ALARM also mails on OK, so a recovery is never silent (an EventFunctionErrors alarm on
// 2026-12-09 left no way to tell from mail whether it had cleared).
describe('template.yaml alarms', () => {
  const blocks = readFileSync(new URL('../../template.yaml', import.meta.url), 'utf8')
    .split(/\n(?=  [A-Za-z0-9]+:\n)/)
    .filter((b) => b.includes('Type: AWS::CloudWatch::Alarm'));

  it('finds the alarms', () => {
    expect(blocks.length).toBeGreaterThan(0);
  });

  it.each(blocks.map((b) => [b.trim().split(':')[0], b]))('%s sends OK to the same topic as ALARM', (_name, block) => {
    const alarm = /AlarmActions:\n((?:\s+- .+\n)+)/.exec(block)?.[1];
    const ok = /OKActions:\n((?:\s+- .+\n)+)/.exec(block)?.[1];
    expect(alarm).toBeDefined();
    expect(ok).toBe(alarm);
  });
});
