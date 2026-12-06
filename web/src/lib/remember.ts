// Which answer-panel fields can be suggested from the CV or saved to answer memory (fill-fact-answers). Client-safe:
// the panel uses it for its Remember switch, the server for what it sends to Groq and what it saves.
import type { FormField } from '$lib/server/remoteApply/fill';

const KINDS = new Set(['text', 'long', 'select', 'radio', 'search']);

/** Not an equal-opportunity question (never sent or saved), and one value a person can state: no files or ticks. */
export const rememberable = (f: FormField) => !f.eeo && KINDS.has(f.kind);

// Money and right-to-work questions read the same across employers but can mean another currency or country.
// shortcut: a keyword list, so wording it has never seen still fills automatically; widen it when a form slips past.
const JURISDICTION = new RegExp(
  [
    // pay: "Expected compensation", "Desired base pay", "Hourly rate", "OTE", "desired annual gross amount (€)"
    String.raw`salary|compensation|remuneration|\bpay\b|\bwages?\b|earnings|\bincome\b|\bote\b|\b(hourly|daily|day) rate|currency`,
    String.raw`\bgross\b|\bnet (amount|income|pay|salary|figure)\b|\b(annual|yearly|monthly) (amount|figure|package)\b|\btotal (package|rewards?)\b`,
    String.raw`[€$£¥₹]|\b(eur|usd|gbp|chf|sek|nok|dkk|pln|ron|czk|huf|cad|aud|nzd|inr|jpy|sgd|hkd)\b`,
    // work eligibility: "eligible to work in...", "legal right to take employment in the UK", "right-to-work"
    String.raw`sponsor|\bvisas?\b|immigration|\bright (to|of) (work|employment|reside|abode|take (up )?employment|be employed)\b`,
    String.raw`\b(authori[sz]ed|eligible|entitled|permitted|allowed|cleared) (to|for) (work|employment|take (up )?employment|be employed|accept employment)\b`,
    String.raw`\bfree to take (up )?employment|\blegal(ly)? (right|status|entitlement|eligibility|authori[sz]ation|permission)\b`,
    String.raw`\blegally (able|authori[sz]ed|eligible|entitled|permitted|allowed)\b|\b(authori[sz]ation|entitlement|permission) to work\b`,
    String.raw`\b(work|employment|working) (permit|eligibility|authori[sz]ation|rights?|entitlement|pass)\b`,
    String.raw`green card|blue card|\bcitizen(ship)?\b|\bh-?1-?b\b|permanent resident|\bresidency\b|residence permit|settled status|leave to remain`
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
export const reviewOnly = (f: FormField) => f.kind === 'long' || f.sensitive === true || jurisdiction(f.label);
