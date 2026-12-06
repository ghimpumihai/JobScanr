// Which answer-panel fields can be suggested from the CV or saved to answer memory (fill-fact-answers). Client-safe:
// the panel uses it for its Remember switch, the server for what it sends to Groq and what it saves.
import type { FormField } from '$lib/server/remoteApply/fill';

const KINDS = new Set(['text', 'long', 'select', 'radio', 'search']);

/** Not an equal-opportunity question (never sent or saved), and one value a person can state: no files or ticks. */
export const rememberable = (f: FormField) => !f.eeo && KINDS.has(f.kind);

// Money and right-to-work questions read the same across employers but can mean another currency or country.
const JURISDICTION = new RegExp(
  [
    // pay: "Expected compensation", "Desired base pay", "Hourly rate", "OTE", "Remuneration expectations"
    String.raw`salary|compensation|remuneration|\bpay\b|\bwages?\b|earnings|\bote\b|\b(hourly|daily|day) rate|currency`,
    // work eligibility: "Are you eligible to work in...", "legally able to work", "right-to-work", "U.S. citizen"
    String.raw`sponsor|\bvisas?\b|immigration|right to work|\b(authori[sz]ed|eligible|entitled|permitted|allowed) to work\b`,
    String.raw`\blegally able to work|\b(work|employment) (permit|eligibility|authori[sz]ation)|authori[sz]ation to work`,
    String.raw`green card|\bcitizen(ship)?\b|\bh-?1-?b\b|permanent resident|\bresidency\b`
  ]
    .join('|')
    .replaceAll(' ', String.raw`[\s_-]+`), // "right-to-work", "work_permit"
  'i'
);

/** A salary, pay, currency, sponsorship, visa or right-to-work question: never filled automatically, on any path. */
export const jurisdiction = (label: string) => JURISDICTION.test(label);

/**
 * Left to the user to check, never typed for them or suggested by AI: essays (long text), and salary or right-to-work
 * questions, whose currency or country may differ from the one a saved answer was given for.
 */
export const reviewOnly = (f: FormField) => f.kind === 'long' || jurisdiction(f.label);
