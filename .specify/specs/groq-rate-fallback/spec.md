# Groq model fallback

Keep GPT-OSS 120B primary. When Groq explicitly throttles the current model,
try the configured fallback using the same API key, endpoint, payload and
consent checks. Honor the provider's cooldown, including long daily resets.
Do not rotate keys, switch providers, or route around an organization-wide
or unidentified limit. If no eligible model remains, retain the existing
safe failure: leave drafts for later, report busy in live drafting, or
leave link candidates for review.
\nSaved-answer similarity that can prefill a field stays on the primary model.\nDefer similarity while throttled and keep deterministic exact matches working.\n