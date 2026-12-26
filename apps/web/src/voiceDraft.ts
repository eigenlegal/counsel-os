/**
 * Pure, session-scoped dictation state helpers ensuring:
 * - Manual typing before, after, or inside a live dictation session is NEVER overwritten (H4).
 * - Late `partial`/`final` events from a stopped, sent, or switched session are cleanly dropped (H5).
 */
export interface VoiceSessionState {
  sessionId: number;
  matterId: string | null;
  threadId: string | null;
  rangeStart: number;
  rangeEnd: number;
  lastRawSpoken: string;
  committedPrefix: string;
}

export function createVoiceSession(params: {
  sessionId: number;
  matterId: string | null;
  threadId: string | null;
  currentDraft: string;
}): VoiceSessionState {
  const end = params.currentDraft.length;
  return {
    sessionId: params.sessionId,
    matterId: params.matterId,
    threadId: params.threadId,
    rangeStart: end,
    rangeEnd: end,
    lastRawSpoken: '',
    committedPrefix: '',
  };
}

/**
 * Updates the active dictation insertion range when the user manually edits the composer
 * during live dictation so subsequent partial/final transcripts never erase manual typing (H4).
 */
export function adjustVoiceSessionForManualEdit(
  session: VoiceSessionState,
  prevDraft: string,
  nextDraft: string,
): VoiceSessionState {
  const { rangeStart, rangeEnd } = session;
  const delta = nextDraft.length - prevDraft.length;

  // Case 1: User edited strictly AFTER the dictated range — range stays intact!
  if (nextDraft.length >= rangeEnd && nextDraft.slice(0, rangeEnd) === prevDraft.slice(0, rangeEnd)) {
    return session;
  }

  // Case 2: User edited strictly BEFORE the dictated range — shift range by length delta!
  const suffixLen = prevDraft.length - rangeStart;
  if (
    rangeStart + delta >= 0 &&
    nextDraft.length >= suffixLen &&
    nextDraft.slice(nextDraft.length - suffixLen) === prevDraft.slice(rangeStart)
  ) {
    return {
      ...session,
      rangeStart: rangeStart + delta,
      rangeEnd: rangeEnd + delta,
    };
  }

  // Case 3: User edited INSIDE the dictated span — commit spoken words so far and anchor future words at the end.
  return {
    ...session,
    rangeStart: nextDraft.length,
    rangeEnd: nextDraft.length,
    committedPrefix: session.lastRawSpoken,
  };
}

/**
 * Applies a cumulative `partial` or `final` transcript from the active voice session
 * into the tracked `[rangeStart, rangeEnd]` span, preserving any surrounding manual edits.
 */
export function applyVoiceTranscript(
  session: VoiceSessionState,
  currentDraft: string,
  rawSpoken: string,
): { nextDraft: string; nextSession: VoiceSessionState } {
  const trimmed = rawSpoken.trim();
  if (!trimmed) {
    return { nextDraft: currentDraft, nextSession: session };
  }

  let effectiveSpoken = trimmed;
  if (session.committedPrefix) {
    if (trimmed.toLowerCase().startsWith(session.committedPrefix.toLowerCase())) {
      effectiveSpoken = trimmed.slice(session.committedPrefix.length).trim();
    } else if (trimmed.length <= session.committedPrefix.length) {
      // Recognizer revised earlier already-manually-edited words; don't duplicate or erase user edits
      return {
        nextDraft: currentDraft,
        nextSession: { ...session, lastRawSpoken: trimmed },
      };
    }
  }

  if (!effectiveSpoken) {
    return {
      nextDraft: currentDraft,
      nextSession: { ...session, lastRawSpoken: trimmed },
    };
  }

  const start = Math.max(0, Math.min(session.rangeStart, currentDraft.length));
  const end = Math.max(start, Math.min(session.rangeEnd, currentDraft.length));
  const before = currentDraft.slice(0, start);
  const after = currentDraft.slice(end);
  const needsLeadingSpace = before.length > 0 && !/\s$/.test(before);
  const needsTrailingSpace = after.length > 0 && !/^\s/.test(after);
  const chunk = `${needsLeadingSpace ? ' ' : ''}${effectiveSpoken}${needsTrailingSpace ? ' ' : ''}`;
  const nextDraft = `${before}${chunk}${after}`;
  const nextEnd = start + (needsLeadingSpace ? 1 : 0) + effectiveSpoken.length;

  return {
    nextDraft,
    nextSession: {
      ...session,
      rangeStart: start,
      rangeEnd: nextEnd,
      lastRawSpoken: trimmed,
    },
  };
}

export function isVoiceEventForActiveSession(
  session: VoiceSessionState | null,
  ev: { sessionId?: number },
  currentContext: { matterId: string | null; threadId: string | null },
): session is VoiceSessionState {
  if (!session) return false;
  if (typeof ev.sessionId === 'number' && ev.sessionId !== session.sessionId) return false;
  if (session.matterId !== currentContext.matterId) return false;
  if (session.threadId !== currentContext.threadId) return false;
  return true;
}
