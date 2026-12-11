/**
 * The admin's stylesheet, served from /admin/admin.css so the CSP can forbid inline styles.
 * Mobile first: Attila works orders from his phone (SCRUM-72 AC8). Brand C3b colours.
 */
export const ADMIN_CSS = `
:root {
  --blue: #4565A6; --green: #3F6B3E; --ink: #1E2E52; --bg: #FBFAF6; --line: #d9dce4;
  --muted: #5a6478; --warn-bg: #fff4e0; --warn: #8a4b00; --bad-bg: #fde8e8; --bad: #9b1c1c;
  --ok-bg: #e8f3e6; --test-bg: #efe6ff; --test: #5b2c9f;
  color-scheme: light;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
a { color: var(--blue); }
header.bar { background: var(--ink); color: #fff; padding: .6rem 1rem; display: flex; gap: 1rem; align-items: center; justify-content: space-between; position: relative; }
header.bar a { color: #fff; font-weight: 600; text-decoration: none; }
header.bar .menu summary { cursor: pointer; list-style: none; font-weight: 600; padding: .35rem .7rem; border: 1px solid rgba(255,255,255,.5); border-radius: 6px; min-height: 44px; display: flex; align-items: center; }
header.bar .menu summary::-webkit-details-marker { display: none; }
header.bar .menu[open] summary { background: rgba(255,255,255,.15); }
header.bar .menu nav { position: absolute; right: 0; top: 100%; z-index: 10; background: var(--ink); min-width: 15rem; padding: .5rem 0; box-shadow: 0 6px 16px rgba(0,0,0,.25); }
header.bar .menu ul { list-style: none; margin: 0; padding: 0; }
header.bar .menu li a { display: block; padding: .7rem 1rem; }
header.bar .menu li a:hover, header.bar .menu li a:focus { background: rgba(255,255,255,.15); }
table.clubs td.tick, table.clubs th.tick { width: 1%; white-space: nowrap; }
table.clubs input[type=checkbox] { width: 1.3rem; height: 1.3rem; margin: 0; vertical-align: middle; }
label.tick { display: inline-flex; gap: .4rem; align-items: center; font-weight: 600; cursor: pointer; }
header.bar .who { font-size: .85rem; opacity: .85; margin: .5rem 1rem 0; }
main { max-width: 60rem; margin: 0 auto; padding: 1rem; }
h1 { font-size: 1.4rem; margin: .25rem 0 1rem; }
h2 { font-size: 1.1rem; margin: 1.75rem 0 .5rem; border-bottom: 1px solid var(--line); padding-bottom: .25rem; }
.filters { display: flex; flex-wrap: wrap; gap: .4rem; margin: 0 0 1rem; padding: 0; list-style: none; }
.filters a { display: inline-block; padding: .3rem .7rem; border: 1px solid var(--line); border-radius: 999px; text-decoration: none; background: #fff; font-size: .9rem; }
.filters a[aria-current="page"] { background: var(--blue); border-color: var(--blue); color: #fff; }
/* SCRUM-113: the Orders table, its options and pager. */
form.list-options { display: flex; flex-wrap: wrap; gap: .5rem 1rem; align-items: end; margin: 0 0 1rem; }
form.list-options fieldset { border: 0; margin: 0; padding: 0; display: flex; gap: .75rem; }
form.list-options legend { float: left; margin-right: .5rem; font-weight: 600; }
form.list-options input[type=search] { min-width: 16rem; }
table.orders th a { color: inherit; text-decoration: none; }
table.orders .ref { font-weight: 700; }
nav.pager ul { display: flex; flex-wrap: wrap; gap: .4rem; list-style: none; padding: 0; margin: .5rem 0; }
nav.pager a, nav.pager span { display: inline-block; padding: .25rem .6rem; border: 1px solid var(--line); border-radius: .35rem; background: #fff; text-decoration: none; }
nav.pager span[aria-current] { background: var(--blue); border-color: var(--blue); color: #fff; }
.vh { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
.disputed-mark { font-weight: 700; color: var(--bad); margin-left: .15rem; }
.badge { display: inline-block; font-size: .75rem; font-weight: 700; letter-spacing: .02em; padding: .05rem .45rem; border-radius: .3rem; background: #eef1f7; vertical-align: middle; }
.badge.test { background: var(--test-bg); color: var(--test); }
.badge.overdue { background: var(--bad-bg); color: var(--bad); }
.badge.due { background: var(--warn-bg); color: var(--warn); }
.badge.failed { background: var(--bad-bg); color: var(--bad); }
.badge.sent { background: var(--ok-bg); color: var(--green); }
.badge.pending, .badge.sending { background: var(--warn-bg); color: var(--warn); }
.empty { color: var(--muted); }
dl.facts { display: grid; grid-template-columns: max-content 1fr; gap: .25rem 1rem; margin: 0; }
dl.facts dt { color: var(--muted); }
dl.facts dd { margin: 0; overflow-wrap: anywhere; }
.paddles { display: grid; gap: 1rem; }
.paddle figure { margin: 0; }
.paddle .photos { display: grid; grid-template-columns: 1fr 1fr; gap: .5rem; }
.paddle img { width: 100%; height: auto; border-radius: .4rem; border: 1px solid var(--line); background: #fff; }
.paddle figcaption { font-size: .85rem; color: var(--muted); }
ol.history, ul.notes, ul.outbox { list-style: none; margin: 0; padding: 0; display: grid; gap: .4rem; }
ol.history li, ul.notes li, ul.outbox li { background: #fff; border: 1px solid var(--line); border-radius: .4rem; padding: .5rem .7rem; }
.small { font-size: .85rem; color: var(--muted); }
.pre { white-space: pre-wrap; overflow-wrap: anywhere; }
.flash { padding: .7rem .9rem; border-radius: .4rem; margin: 0 0 1rem; }
.flash.error { background: var(--bad-bg); color: var(--bad); }
.flash.done { background: var(--ok-bg); color: var(--green); }
.flash.warn { background: var(--warn-bg); color: var(--warn); }
#replace-prompt { scroll-margin: 1rem 0; } /* SCRUM-130 UAT: a save lands on it, not flush with the edge */
details.action { background: #fff; border: 1px solid var(--line); border-radius: .5rem; margin: 0 0 .5rem; }
details.action summary { cursor: pointer; padding: .7rem .9rem; font-weight: 600; }
details.action form, form.details { padding: 0 .9rem .9rem; display: grid; gap: .6rem; }
form.details { background: #fff; border: 1px solid var(--line); border-radius: .5rem; padding: .9rem; margin: .5rem 0; } /* SCRUM-130 UAT: the details form, now in the Edit section */
label { display: grid; gap: .2rem; font-size: .95rem; }
label.check { display: flex; gap: .5rem; align-items: center; justify-content: flex-start; }
label.check input { width: auto; flex: none; margin: 0; }
fieldset { border: 0; padding: 0; margin: 0; display: grid; gap: .3rem; }
legend { font-size: .95rem; padding: 0; margin-bottom: .2rem; }
/* SCRUM-63 (3 Nov): the codes form shows only the fields for the kind of code chosen. No script:
   the admin's CSP allows none, so :has() does it; the server ignores the hidden fields anyway. */
form:has(input[name="mode"][value="shared"]:checked) .personal-only,
form:has(input[name="mode"][value="personal"]:checked) .shared-only { display: none; }
input, textarea, select { font: inherit; padding: .5rem .6rem; border: 1px solid #b8bfcc; border-radius: .35rem; width: 100%; background: #fff; color: inherit; }
textarea { min-height: 5rem; }
button { font: inherit; font-weight: 600; padding: .6rem 1rem; border: 0; border-radius: .4rem; background: var(--blue); color: #fff; cursor: pointer; justify-self: start; min-height: 2.75rem; }
button.danger { background: var(--bad); }
button.secondary { background: #fff; color: var(--blue); border: 1px solid var(--blue); min-height: 2.25rem; padding: .3rem .8rem; }
form.inline { display: inline; }
.test-note { background: var(--test-bg); color: var(--test); padding: .5rem .8rem; border-radius: .4rem; font-size: .9rem; }
@media (min-width: 48rem) {
  .paddles { grid-template-columns: 1fr 1fr; }
}
/* SCRUM-84: document lists and the printable document. */
table.list, table.doc-lines { width: 100%; border-collapse: collapse; background: #fff; }
table.list th, table.list td, table.doc-lines th, table.doc-lines td { text-align: left; padding: .45rem .6rem; border-bottom: 1px solid var(--line); vertical-align: top; }
.num { text-align: right !important; white-space: nowrap; }
article.doc { background: #fff; border: 1px solid var(--line); border-radius: .5rem; padding: 1.5rem; max-width: 46rem; color: #111; }
.doc-head { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 1rem; }
.doc-head h1 { margin: 0 0 .5rem; }
.doc-meta { display: grid; grid-template-columns: max-content 1fr; gap: .1rem .8rem; margin: 0; }
.doc-meta dt { color: var(--muted); }
.doc-meta dd { margin: 0; }
.doc-seller { text-align: right; }
.doc-buyer { margin: 1.25rem 0; }
table.doc-lines tfoot .total th, table.doc-lines tfoot .total td { font-weight: 700; border-bottom: 2px solid #111; }
table.doc-lines td.gst { border-bottom: 0; }
.doc-paid { font-weight: 600; }
code { overflow-wrap: anywhere; word-break: break-all; }
article.doc { overflow-wrap: anywhere; }
@media (max-width: 30rem) {
  table.list { display: block; overflow-x: auto; }
  article.doc { padding: 1rem; }
  table.list th, table.list td, table.doc-lines th, table.doc-lines td { padding: .35rem .3rem; font-size: .9rem; }
  .doc-seller { text-align: left; }
}
.doc-test { background: var(--test-bg); color: var(--test); padding: .5rem .8rem; border-radius: .4rem; }
@media print {
  header.bar, .no-print { display: none !important; }
  body, main { background: #fff; margin: 0; padding: 0; }
  article.doc { border: 0; padding: 0; max-width: none; }
}
/* SCRUM-125: the club page's tables scroll both ways in a box; the log's details stay on one line. */
.scroll { overflow: auto; max-height: 30rem; border: 1px solid var(--line); border-radius: .4rem; margin: .25rem 0; }
.scroll:focus-visible { outline: 3px solid var(--blue); outline-offset: 2px; }
.scroll table.list { display: table; width: max-content; min-width: 100%; }
.scroll table.list thead th { position: sticky; top: 0; background: #fff; z-index: 1; }
table.log code { white-space: pre; word-break: normal; overflow-wrap: normal; }
.table-foot { display: flex; flex-wrap: wrap; gap: .25rem 1.5rem; align-items: center; }
.table-foot form.list-options { margin: 0; }
details.action fieldset, form.details fieldset { border: 1px solid var(--line); border-radius: .4rem; display: grid; gap: .6rem; padding: .6rem .8rem; margin: 0; }
details.section { margin: 1.75rem 0 .5rem; }
details.section > summary { cursor: pointer; border-bottom: 1px solid var(--line); padding-bottom: .25rem; }
details.section > summary :is(h2, h3) { display: inline; border: 0; margin: 0; padding: 0; }
details.action fieldset legend, form.details fieldset legend { font-weight: 600; padding: 0 .3rem; }
/* SCRUM-114: the link-request counters sit behind one line. */
details.link-requests { margin: 1.5rem 0; }
details.link-requests > summary { cursor: pointer; }
details.link-requests > summary h2 { display: inline; font-size: 1.1rem; }
/* SCRUM-121: the Documentation section (rendered Markdown). Wide tables scroll on their own. */
.docs-nav ul { list-style: none; display: flex; flex-wrap: wrap; gap: .4rem; margin: .25rem 0 1rem; padding: 0; }
.docs-nav a { display: inline-block; padding: .3rem .7rem; border: 1px solid var(--line); border-radius: 999px; text-decoration: none; background: #fff; font-size: .9rem; }
.docs-nav a[aria-current="page"] { background: var(--blue); border-color: var(--blue); color: #fff; }
ul.docs-pages { margin: .25rem 0 1rem; }
article.docs { max-width: 46rem; overflow-wrap: break-word; }
article.docs h1 { margin-top: 0; }
article.docs img { max-width: 100%; height: auto; border: 1px solid var(--line); border-radius: .4rem; }
article.docs table { display: block; overflow-x: auto; border-collapse: collapse; margin: 1rem 0; }
article.docs th, article.docs td { border: 1px solid var(--line); padding: .35rem .6rem; text-align: left; vertical-align: top; }
article.docs th { background: #eef1f7; }
article.docs blockquote { margin: 1rem 0; padding: .1rem 1rem; border-left: 4px solid var(--blue); background: #eef1f7; }
article.docs code { background: #eef1f7; padding: .05rem .3rem; border-radius: .25rem; font-size: .9em; }
article.docs pre { overflow-x: auto; background: #eef1f7; padding: .75rem; border-radius: .4rem; }
article.docs pre code { background: none; padding: 0; }
`;
