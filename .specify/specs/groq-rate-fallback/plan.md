# Plan

Use one cooldown table per service process. Background drafting and saved
question matching (primary-only) share a table per digest run; live redraft and suggestions
share one in the web process. Link repair uses its existing model order with
the same rules for throttling. Tables are deliberately not distributed:
Groq is authoritative across processes and same-account usage.
