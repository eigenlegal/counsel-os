import { describe, expect, test } from 'bun:test';
import { extractExternalFileArgs } from './external-open';

describe('extractExternalFileArgs', () => {
  test('extracts supported document paths from packaged Windows/Linux argv', () => {
    const argv = [
      'C:\\Users\\lawyer\\AppData\\Local\\Programs\\Counsel OS\\Counsel OS.exe',
      '--allow-file-access-from-files',
      'C:\\Users\\lawyer\\Desktop\\NDA-v2.docx',
      'C:\\Users\\lawyer\\Desktop\\Exhibit-A.PDF',
      'C:\\Users\\lawyer\\Desktop\\malware.exe',
    ];
    expect(extractExternalFileArgs(argv, true)).toEqual([
      'C:\\Users\\lawyer\\Desktop\\NDA-v2.docx',
      'C:\\Users\\lawyer\\Desktop\\Exhibit-A.PDF',
    ]);
  });

  test('skips app directory argument when unpackaged and respects -- sentinel', () => {
    const argv = [
      '/path/to/electron',
      '/path/to/apps/desktop',
      '--inspect=9229',
      '--',
      '-leading-dash.docx',
      'notes.md',
      'readme.txt',
      'image.png',
    ];
    expect(extractExternalFileArgs(argv, false)).toEqual(['-leading-dash.docx', 'notes.md', 'readme.txt']);
  });

  test('resolves relative paths against second-instance workingDirectory while preserving absolute paths', () => {
    const argv = [
      '/Applications/Counsel OS.app/Contents/MacOS/Counsel OS',
      'drafts/MSA-v3.docx',
      '/abs/Exhibit-B.pdf',
      'C:\\Users\\lawyer\\Desktop\\Schedule.docx',
    ];
    expect(extractExternalFileArgs(argv, true, '/tmp/second-instance-cwd')).toEqual([
      '/tmp/second-instance-cwd/drafts/MSA-v3.docx',
      '/abs/Exhibit-B.pdf',
      'C:\\Users\\lawyer\\Desktop\\Schedule.docx',
    ]);
  });
});
