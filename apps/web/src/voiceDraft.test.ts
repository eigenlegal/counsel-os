import { describe, expect, test } from 'bun:test';
import {
  adjustVoiceSessionForManualEdit,
  applyVoiceTranscript,
  createVoiceSession,
  isVoiceEventForActiveSession,
} from './voiceDraft';
import { plainTextToSafeHtml } from './components/InlineCards';

describe('Milestone B UI helpers (H4, H5, L6 regressions)', () => {
  test('H4: manual typing AFTER dictated text is never overwritten by subsequent partial/final transcripts', () => {
    let draft = 'SECRET';
    let session = createVoiceSession({
      sessionId: 1,
      matterId: 'm1',
      threadId: 't1',
      currentDraft: draft,
    });

    const p1 = applyVoiceTranscript(session, draft, 'words 4');
    draft = p1.nextDraft;
    session = p1.nextSession;
    expect(draft).toBe('SECRET words 4');

    // User manually appends text while still dictating
    const edited = `${draft} TYPED-EDIT`;
    session = adjustVoiceSessionForManualEdit(session, draft, edited);
    draft = edited;
    expect(draft).toBe('SECRET words 4 TYPED-EDIT');

    // Next partial updates the spoken phrase WITHOUT erasing TYPED-EDIT!
    const p2 = applyVoiceTranscript(session, draft, 'words 7');
    draft = p2.nextDraft;
    expect(draft).toBe('SECRET words 7 TYPED-EDIT');
  });

  test('H4: manual typing BEFORE dictated text shifts the dictation span safely', () => {
    let draft = 'Review';
    let session = createVoiceSession({
      sessionId: 2,
      matterId: 'm1',
      threadId: 't1',
      currentDraft: draft,
    });

    const p1 = applyVoiceTranscript(session, draft, 'clause 3');
    draft = p1.nextDraft;
    session = p1.nextSession;
    expect(draft).toBe('Review clause 3');

    const edited = `URGENT: ${draft}`;
    session = adjustVoiceSessionForManualEdit(session, draft, edited);
    draft = edited;

    const p2 = applyVoiceTranscript(session, draft, 'clause 3 and 4');
    expect(p2.nextDraft).toBe('URGENT: Review clause 3 and 4');
  });

  test('H5: late voice events for wrong sessionId, matterId, or threadId are dropped', () => {
    const session = createVoiceSession({
      sessionId: 5,
      matterId: 'alpha',
      threadId: 't-alpha',
      currentDraft: '',
    });
    expect(isVoiceEventForActiveSession(session, { sessionId: 5 }, { matterId: 'alpha', threadId: 't-alpha' })).toBe(true);
    expect(isVoiceEventForActiveSession(session, { sessionId: 4 }, { matterId: 'alpha', threadId: 't-alpha' })).toBe(false);
    expect(isVoiceEventForActiveSession(session, { sessionId: 5 }, { matterId: 'beta', threadId: 't-alpha' })).toBe(false);
    expect(isVoiceEventForActiveSession(session, { sessionId: 5 }, { matterId: 'alpha', threadId: 't-other' })).toBe(false);
    expect(isVoiceEventForActiveSession(null, { sessionId: 5 }, { matterId: 'alpha', threadId: 't-alpha' })).toBe(false);
  });

  test('L6: plainTextToSafeHtml escapes HTML injection and formats bold + bullets', () => {
    const html = plainTextToSafeHtml('**Summary:** <script>alert(1)</script>\n\n- Cap at **12 months**\n- Remove residual clause');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('<strong>Summary:</strong>');
    expect(html).toContain('<ul><li>Cap at <strong>12 months</strong></li><li>Remove residual clause</li></ul>');
  });
});
