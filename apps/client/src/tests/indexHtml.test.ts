import { readFileSync } from 'node:fs';
import path from 'node:path';

describe('index.html', () => {
  it('declares UK English as the page language', () => {
    const html = readFileSync(
      path.resolve(__dirname, '../../index.html'),
      'utf8'
    );

    expect(html).toContain('<html lang="en-GB">');
  });
});
