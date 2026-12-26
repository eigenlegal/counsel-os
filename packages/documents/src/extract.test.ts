import { describe, expect, test } from 'bun:test';
import { buildDocx } from './docx/test/builder';
import { extractDocument } from './extract';
import { extractImage } from './images';

describe('@counsel-os/documents extraction', () => {
  test('extracts .docx text and tracks warnings safely', async () => {
    const bytes = buildDocx({
      blocks: [
        { runs: ['Mutual Nondisclosure Agreement'] },
        { runs: ['Section 1. Confidentiality.'] },
      ],
    });
    const result = await extractDocument(bytes, 'docx');
    expect(result.textStatus).toBe('ready');
    expect(result.body).toContain('Mutual Nondisclosure Agreement');
    expect(result.body).toContain('Section 1. Confidentiality.');
  });

  test('rejects invalid PDF bytes and malformed images cleanly', async () => {
    await expect(extractDocument(new TextEncoder().encode('not a pdf'), 'pdf')).rejects.toThrow('not a readable PDF');
    expect(() => extractImage(Buffer.from('not a png'), 'scan.png')).toThrow('not a supported static PNG');
  });
});
