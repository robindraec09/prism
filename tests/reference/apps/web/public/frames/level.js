// Shared by every level of the frames page: counts presses of this document's "Press" button and
// reports each one to the top page, which lists them in its frame log.
/* global document, prism, window */
'use strict';
(function () {
  const button = document.querySelector('[data-testid="press"]');
  const level = document.querySelector('[data-testid="frame-level"]').textContent;
  let presses = 0;
  button.addEventListener('click', () => {
    presses += 1;
    prism.show('press-count', String(presses));
    // The top page checks the sender's origin; the message holds nothing private.
    window.top.postMessage(`level ${level} pressed (origin ${prism.here})`, '*');
  });
})();
