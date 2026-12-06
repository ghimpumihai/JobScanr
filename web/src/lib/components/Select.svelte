<script lang="ts">
  // Custom dropdown replacing the native <select>; a hidden input keeps FormData working.
  // Focus stays on the button; the highlighted option is announced through aria-activedescendant (#176).
  // onvaluechange runs once per user choice that changes the value, after the hidden input, the button and any bound
  // parent state show it (#180: the Settings unsaved-changes guard). Mount, code-driven updates, re-choosing the
  // current option, Escape and Tab never call it.
  import { flushSync } from 'svelte';
  type Option = { value: string; label: string };
  let {
    name,
    value = $bindable(''),
    options,
    labelledby,
    onvaluechange
  }: { name: string; value?: string; options: Option[]; labelledby?: string; onvaluechange?: (value: string) => void } =
    $props();

  const id = $derived(`dd-${name}`);
  const optId = (i: number) => `${id}-opt-${i}`;
  let open = $state(false);
  let active = $state(0);
  let root: HTMLDivElement;
  const selected = $derived(options.find((o) => o.value === value));

  function show() {
    if (!options.length) return;
    active = Math.max(0, options.findIndex((o) => o.value === value));
    open = true;
  }
  function pick(i: number) {
    const o = options[i];
    const changed = !!o && o.value !== value;
    if (changed) value = o.value;
    open = false;
    if (!changed) return;
    flushSync(); // the hidden input, the button and any bound parent state hold the new choice before the callback
    onvaluechange?.(o.value);
  }
  function onkeydown(e: KeyboardEvent) {
    if (e.key === 'Tab') return void (open = false);
    if (e.key === 'Escape') {
      if (open) e.preventDefault();
      return void (open = false);
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) return show();
      if (!options.length) return;
      active = (active + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length;
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (open) pick(active);
      else show();
    }
  }
</script>

<svelte:window onpointerdown={(e) => { if (open && !root.contains(e.target as Node)) open = false; }} />

<div class="dd" bind:this={root}>
  <input type="hidden" {name} {value} />
  <button
    type="button"
    class="input dd-btn"
    role="combobox"
    aria-haspopup="listbox"
    aria-expanded={open}
    aria-controls={open ? id : undefined}
    aria-activedescendant={open && options[active] ? optId(active) : undefined}
    aria-labelledby={labelledby}
    onclick={() => (open ? (open = false) : show())}
    {onkeydown}
  >
    <span class:dim={!selected?.value}>{selected?.label ?? ''}</span>
    <svg class="chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
  </button>
  {#if open}
    <!-- A mouse pick must not move focus off the button, and must not reach the wrapping <label>,
         whose activation would click the button again and reopen the list (#176). -->
    <ul class="dd-pop" role="listbox" {id} onmousedown={(e) => e.preventDefault()}>
      {#each options as o, i (o.value)}
        <li
          id={optId(i)}
          role="option"
          aria-selected={o.value === value}
          class:on={i === active}
          onpointerenter={() => (active = i)}
          onclick={(e) => {
            e.preventDefault();
            pick(i);
          }}
          onkeydown={() => {}}
        >
          <span>{o.label}</span>
          {#if o.value === value}<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#3ddc97" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12l5 5 9-10" /></svg>{/if}
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .dd { position: relative; }
  .dd-btn { width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px; text-align: left; cursor: pointer; }
  .dd-btn:hover { border-color: #3a3f4b; }
  .dd-btn[aria-expanded='true'] { border-color: #ffffff; }
  .dd-btn .dim { color: #7d8594; }
  .chev { color: #9aa3b2; flex: none; transition: transform .18s ease; }
  .dd-btn[aria-expanded='true'] .chev { transform: rotate(180deg); }
  .dd-pop { position: absolute; z-index: 40; left: 0; right: 0; top: calc(100% + 6px); margin: 0; padding: 6px; list-style: none; max-height: 280px; overflow-y: auto; border-radius: 14px; background: #15171c; border: 1px solid #2a2e37; box-shadow: 0 16px 40px rgba(0, 0, 0, .5); transform-origin: 50% 0; animation: pop .18s cubic-bezier(.2, .8, .2, 1) both; }
  li { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 38px; padding: 0 12px; border-radius: 9px; font-size: 15px; color: #e6e9ef; cursor: pointer; }
  li.on { background: #1d2026; color: #ffffff; }
</style>
