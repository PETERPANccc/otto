import { readFileSync } from 'node:fs';

export function nativeSource(submit = true) {
  const read = name => readFileSync(new URL(name, import.meta.url), 'utf8').replace(/^\uFEFF/, '');
  const helpers = ['visible-controls.ps1', 'activate-window.ps1'].map(name => `. {\n${read(name)}\n}`).join('\n');
  // Task content stays on private stdin, never interpolated into PowerShell 5.1 command source.
  return submit ? helpers + '\n' + read('submit-workbuddy.ps1') : helpers;
}
