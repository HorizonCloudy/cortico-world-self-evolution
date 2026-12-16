export const windows = process.platform === 'win32';
export const node = (source, ...args) => ({ command: process.execPath, args: ['-e', source, ...args] });
export const delayed = (ms, text, code = 0) =>
  node(`setTimeout(() => { console.log(${JSON.stringify(text)}); process.exitCode = ${code}; }, ${ms})`);

export function rows(prefix, count, width, char, head = '', tail = '', code = 0) {
  const lines = Array.from({ length: count }, (_, i) => prefix + String(i).padStart(3, '0') + '-' + char.repeat(width));
  const text = [head, ...lines, tail].filter(Boolean).join('\n');
  return node('console.log(process.argv[1]); process.exitCode = +process.argv[2]', text, String(code));
}
