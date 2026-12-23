// Category cards that have subcategory groups render a tab bar plus one panel per group.
// Without JavaScript all panels stay visible, each under its own heading.
// With it, the first tab is selected and clicking a tab shows only that panel.
// If the clicked tab is partly or fully out of view in the scrolling tab bar, the bar
// scrolls so the whole tab is visible (desktop and mobile).
(function () {
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const EDGE_GAP = 8; // px of breathing room kept between the tab and the bar's edge

  function revealTab(tab) {
    const list = tab.parentElement;
    if (!list || list.scrollWidth <= list.clientWidth) return; // nothing scrolls

    const listBox = list.getBoundingClientRect();
    const tabBox = tab.getBoundingClientRect();
    let delta = 0;

    if (tabBox.left < listBox.left + EDGE_GAP) {
      delta = tabBox.left - (listBox.left + EDGE_GAP);        // cut off on the left: scroll left
    } else if (tabBox.right > listBox.right - EDGE_GAP) {
      delta = tabBox.right - (listBox.right - EDGE_GAP);      // cut off on the right: scroll right
    }

    if (delta !== 0) {
      list.scrollTo({ left: list.scrollLeft + delta, behavior: reduceMotion ? 'auto' : 'smooth' });
    }
  }

  document.querySelectorAll('.tag-tabs').forEach(function (root) {
    const tabs = Array.from(root.querySelectorAll('[role="tab"]'));
    const panels = Array.from(root.querySelectorAll('[role="tabpanel"]'));
    if (!tabs.length || tabs.length !== panels.length) return;

    function select(index) {
      tabs.forEach(function (tab, i) {
        tab.setAttribute('aria-selected', i === index ? 'true' : 'false');
      });
      panels.forEach(function (panel, i) {
        panel.hidden = i !== index;
      });
    }

    tabs.forEach(function (tab, i) {
      tab.addEventListener('click', function () {
        select(i);
        revealTab(tab);
      });
    });

    root.classList.add('tabs-ready');
    select(0);
  });
})();
