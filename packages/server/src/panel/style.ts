// One stylesheet, served from the panel itself: it loads nothing from anywhere else. The
// typeface is the one of the system for the same reason. Colour only repeats what a word or
// the shape of a mark already says.
export const STYLE = `
:root {
  color-scheme: light dark;
  --ground: #e9edf0; --sheet: #fbfcfd; --ink: #14222e; --quiet: #4c5d6b; --line: #c5ced6;
  --link: #0b5394; --failed: #a5231b; --waiting: #7d5300; --sent: #1c6440;
}
@media (prefers-color-scheme: dark) {
  :root {
    --ground: #15202a; --sheet: #1c2a36; --ink: #e6ecf1; --quiet: #a3b3c0; --line: #3a4c5b;
    --link: #8cc4f5; --failed: #ff9d91; --waiting: #eebd62; --sent: #83d3a5;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0; background: var(--ground); color: var(--ink);
  font: 1rem/1.5 system-ui, sans-serif; font-variant-numeric: tabular-nums;
}
a { color: var(--link); text-underline-offset: 0.2em; }
:focus-visible { outline: 3px solid var(--link); outline-offset: 2px; }
.page { max-width: 72rem; margin: 0 auto; padding: 1.5rem 1rem 4rem; }
.top { display: flex; align-items: center; min-height: 2.75rem; }
.top a { font-weight: 650; color: inherit; text-decoration: none; padding: 0.6rem 0; }
h1 { font-size: 2.25rem; line-height: 1.15; font-weight: 650; letter-spacing: -0.02em;
  margin: 2rem 0 0.5rem; max-width: 24ch; overflow-wrap: anywhere; text-wrap: balance; }
h2 { font-size: 1.125rem; margin: 0; }
p { margin: 0 0 0.75rem; max-width: 65ch; }
.quiet { color: var(--quiet); }
.notices { margin: 1.5rem 0 0; padding: 0; list-style: none; display: grid; gap: 0.5rem; }
.notices li { color: var(--waiting); }
form.filters { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: end; margin: 2.5rem 0 1rem; }
.filters label { display: grid; gap: 0.25rem; font-size: 0.875rem; color: var(--quiet); }
select, input, button {
  font: inherit; min-height: 2.75rem; padding: 0 0.75rem; color: var(--ink);
  background: var(--sheet); border: 1px solid var(--quiet); border-radius: 4px; max-width: 100%;
}
button { cursor: pointer; font-weight: 600; }
button.main { background: var(--link); border-color: var(--link); color: var(--sheet); padding: 0 1.25rem; }
button:active { transform: translateY(1px); }
table { width: 100%; border-collapse: collapse; background: var(--sheet); }
th, td { text-align: left; vertical-align: top; padding: 0.7rem 0.75rem; }
th { font-size: 0.875rem; font-weight: 600; color: var(--quiet); }
tbody tr { border-top: 1px solid var(--line); }
td { overflow-wrap: anywhere; }
td.when { white-space: nowrap; }
.reason { display: block; font-size: 0.875rem; color: var(--quiet); }
.status { font-weight: 600; white-space: nowrap; }
.status.failed, .status.expired { color: var(--failed); }
.status.pending, .status.sending { color: var(--waiting); }
.status.sent { color: var(--sent); }
/* The trail: one mark for each time a provider was called. */
.trails { display: grid; gap: 0.3rem; }
.trail { display: flex; flex-wrap: wrap; align-items: center; gap: 3px; }
.trail .to { width: 5rem; font-size: 0.875rem; color: var(--quiet); }
.mark { width: 0.8rem; height: 0.8rem; border: 2px solid var(--quiet); flex: none; }
.mark.sent { background: var(--sent); border-color: var(--sent); }
.mark.retry, .mark.misconfigured { border-color: var(--waiting);
  background: linear-gradient(to top right, transparent 42%, var(--waiting) 42% 58%, transparent 58%); }
.mark.permanent { background: var(--failed); border-color: var(--failed); transform: rotate(45deg) scale(0.85); }
.mark.unknown { border-style: dashed; border-color: var(--failed); }
.mark.open { border-style: dotted; }
.more { font-size: 0.875rem; color: var(--quiet); }
.next { margin-top: 1rem; display: inline-block; padding: 0.6rem 0; }
.empty { background: var(--sheet); padding: 2rem 1rem; }
.empty p:last-child { margin: 0; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 0.4rem 1.5rem; margin: 1.5rem 0 2rem; }
dt { color: var(--quiet); } dd { margin: 0; overflow-wrap: anywhere; }
.delivery { background: var(--sheet); padding: 1rem; margin-top: 1rem; }
.delivery header { display: flex; flex-wrap: wrap; gap: 0.25rem 1rem; align-items: baseline; }
.delivery p { margin: 0.25rem 0 0; }
.delivery ol { list-style: none; margin: 1rem 0 0; padding: 0; display: grid; gap: 0.6rem; }
.delivery li { display: grid; grid-template-columns: 1rem 12rem 1fr; gap: 0 0.75rem; }
.delivery .mark { margin-top: 0.35rem; }
.hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
@media (max-width: 44rem) {
  h1 { font-size: 1.75rem; }
  .filters label, .filters button { width: 100%; }
  thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  table, tbody, tr, td { display: block; }
  td { padding: 0.15rem 1rem; }
  tr td:first-child { padding-top: 0.8rem; } tr td:last-child { padding-bottom: 0.8rem; }
  dl { grid-template-columns: 1fr; gap: 0; } dd { margin-bottom: 0.6rem; }
  .delivery li { grid-template-columns: 1rem 1fr; }
  .delivery li > :last-child { grid-column: 2; }
}
`;
