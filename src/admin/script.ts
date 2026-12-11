/**
 * SCRUM-111: the admin's only script, served from /admin/admin.js (the CSP allows scripts from the
 * admin itself and nothing else: no inline script). It makes the Clubs list's "All clubs" box tick
 * or clear every club's box, and keeps it in step when single clubs are ticked or unticked. Every box
 * starts unticked on each page load, back and forward included (decided 8 Dec 2026). SCRUM-114: a
 * Close button inside a <details> closes it. SCRUM-130 UAT: on a club page, the result of an action
 * (?done=, ?replace=) is taken out of the address once shown, so a refresh or a later visit is a plain
 * visit: "Edit the club's details" closed, no repeated message.
 */
export const ADMIN_JS = `(() => {
  // SCRUM-114: a Close button inside a <details> closes it.
  for (const b of document.querySelectorAll('[data-close-details]')) {
    b.addEventListener('click', () => {
      const d = b.closest('details');
      if (d) d.open = false;
    });
  }
})();
(() => {
  // SCRUM-130 UAT: the section opens after an action; a refresh shouldn't reopen it.
  if (!document.querySelector('[data-testid="edit-section"]')) return;
  const url = new URL(location.href);
  if (!url.searchParams.has('done') && !url.searchParams.has('replace')) return;
  url.searchParams.delete('done');
  url.searchParams.delete('replace');
  // The #replace-prompt fragment stays: removing it here would stop the browser scrolling to the note.
  history.replaceState(history.state, '', url.pathname + url.search + url.hash);
})();
(() => {
  const all = document.getElementById('all-clubs');
  if (!all) return;
  const boxes = () => [...document.querySelectorAll('input[name="club"]:not(:disabled)')];
  const sync = () => {
    const b = boxes();
    const on = b.filter((x) => x.checked).length;
    all.checked = b.length > 0 && on === b.length;
    all.indeterminate = on > 0 && on < b.length;
  };
  const clear = () => {
    for (const b of boxes()) b.checked = false;
    sync();
  };
  all.addEventListener('change', () => {
    for (const b of boxes()) b.checked = all.checked;
    all.indeterminate = false;
  });
  for (const b of boxes()) b.addEventListener('change', sync);
  window.addEventListener('pageshow', clear);
  clear();
})();
`;
