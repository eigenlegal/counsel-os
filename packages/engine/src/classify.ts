import type { TaskId } from '@counsel-os/contracts';

const RULES: ReadonlyArray<{ task: TaskId; pattern: RegExp }> = [
  { task: 'docket', pattern: /\b(docket|deadlines?|expiring|due in|renewal window|upcoming dates?)\b/i },
  { task: 'retro', pattern: /\b(retro|retrospective|practice analytics|negotiation trends)\b/i },
  { task: 'redline', pattern: /\b(redline|mark ?up|tracked changes|apply edits)\b/i },
  { task: 'compare', pattern: /\b(compare|what did they change|round ?\d|diff rounds|counterparty markup)\b/i },
  { task: 'review', pattern: /\b(review|triage|assess|evaluate|is this clause|acceptable|check compliance|compliant with)\b/i },
  { task: 'draft', pattern: /\b(draft|write a|counter-?language|memo|email to|notice|policy)\b/i },
  { task: 'summarize', pattern: /\b(summarize|summary|brief|executive overview|tl;?dr)\b/i },
  { task: 'extract', pattern: /\b(extract|list all|defined terms|parties|key dates|qa check|cross-?references)\b/i },
  { task: 'remember', pattern: /\b(remember|save to practice|update our standards|update .* file|close this matter)\b/i },
  { task: 'research', pattern: /\b(what'?s our position|what did we agree|what'?s the law|statute|cfr|usc|case law|precedent)\b/i },
];

export function classifyTaskByRules(message: string, fallback: TaskId = 'chat'): TaskId {
  for (const rule of RULES) {
    if (rule.pattern.test(message)) return rule.task;
  }
  return fallback;
}
