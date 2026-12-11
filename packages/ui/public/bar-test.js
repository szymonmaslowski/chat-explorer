const report = () => {
  const px = (id) => getComputedStyle(document.getElementById(id)).paddingTop;
  const lines = [
    `user agent: ${navigator.userAgent}`,
    `safe-area-inset-bottom: ${px('probe')}`,
    `safe-area-max-inset-bottom: ${px('probe-max')}`,
    `window.innerHeight: ${innerHeight}`,
    `visualViewport.height: ${visualViewport.height}`,
    `screen.height: ${screen.height}`,
    `device pixel ratio: ${devicePixelRatio}`,
    `display-mode standalone: ${matchMedia('(display-mode: standalone)').matches}`,
    `viewport meta: ${document.querySelector('meta[name=viewport]').content}`,
    `service worker controls page: ${Boolean(navigator.serviceWorker?.controller)}`,
  ];
  document.getElementById('out').textContent = lines.join('\n');
};
report();
addEventListener('resize', report);
addEventListener('scroll', report);
