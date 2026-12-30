// Shared by every page of the reference web app. Loaded after /config.js, at the end of <body>.
/* global document, location, window */
'use strict';
(function () {
  const ref = window.PRISM_REF;
  const here = location.origin === ref.originB ? 'B' : 'A';
  for (const el of document.querySelectorAll('[data-testid="origin"]')) el.textContent = here;

  window.prism = {
    ref,
    /** 'A' or 'B': which of the two origins served this page. */
    here,
    /** The same path on the other origin, or on the one named. */
    url(path, origin) {
      const target = origin ?? (here === 'A' ? 'B' : 'A');
      return (target === 'B' ? ref.originB : ref.originA) + path;
    },
    /** Sets the text of the element with this test ID. */
    show(testId, text) {
      const el = document.querySelector(`[data-testid="${testId}"]`);
      if (el) el.textContent = text;
    },
    /** Appends a line to a list (`<ol>` or `<ul>`) with this test ID. */
    log(testId, text) {
      const list = document.querySelector(`[data-testid="${testId}"]`);
      if (!list) return;
      const item = document.createElement('li');
      item.textContent = text;
      list.append(item);
    },
    /** Marks the page as loaded: its script ran to the end without throwing. */
    ready() {
      document.documentElement.dataset.ready = 'true';
    },
  };
})();
