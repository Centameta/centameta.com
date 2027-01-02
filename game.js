// The ball and two bars on the homepage. Each bar slides to catch the ball,
// and the place where the ball lands on a bar changes its angle.
(() => {
  const overlay = document.querySelector('.breakout-overlay');
  const topBar = document.querySelector('.breakout-bar.top');
  const bottomBar = document.querySelector('.breakout-bar.bottom');
  const ball = document.querySelector('.breakout-ball');
  const logo = document.querySelector('.brand-mark');
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  // Sizes in px, speeds in px per second.
  const r = 4.5;
  const barH = 2;
  const barSpeed = 230;
  let w = 0;
  let topY = 0;
  let bottomY = 0;
  let topW = 0;
  let bottomW = 0;
  let topX;
  let bottomX;
  let x;
  let y;
  let vx = 120;
  let vy = 250;
  let lastTime = 0;

  const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

  function refreshBounds() {
    w = overlay.offsetWidth;
    topW = topBar.offsetWidth;
    bottomW = bottomBar.offsetWidth;

    // The top bar sits in the header, just under the logo. The bottom bar sits in the footer.
    const rowsInHeader = matchMedia('(max-width: 56rem)').matches;
    topY = logo.getBoundingClientRect().bottom - overlay.getBoundingClientRect().top + (rowsInHeader ? 0 : 14);
    bottomY = Math.max(topY + 150, overlay.offsetHeight - (innerWidth < 980 ? 98 : 124));

    x ??= w * 0.52;
    y ??= topY + 26;
    topX ??= (w - topW) * 0.5;
    bottomX ??= (w - bottomW) * 0.45;

    topX = clamp(topX, 0, w - topW);
    bottomX = clamp(bottomX, 0, w - bottomW);
    x = clamp(x, r, w - r);
    y = clamp(y, topY + r + barH, bottomY - r);
  }

  function draw() {
    topBar.style.transform = `translate(${topX}px, ${topY}px)`;
    bottomBar.style.transform = `translate(${bottomX}px, ${bottomY}px)`;
    ball.style.transform = `translate(${x - r}px, ${y - r}px)`;
  }

  function moveBar(barX, barW, targetX, dt) {
    const delta = targetX - (barX + barW * 0.5);
    return clamp(barX + Math.sign(delta) * Math.min(Math.abs(delta), barSpeed * dt), 0, w - barW);
  }

  function hitBar(barX, barW) {
    const caught = x >= barX && x <= barX + barW;
    const middle = barX + barW * 0.5;
    if (caught) vx = clamp(vx + clamp((x - middle) / (barW * 0.5), -1, 1) * 95, -220, 220);
    else x = middle;
    vy = -vy;
    replaySimulation();
    return caught;
  }

  function tick(time) {
    requestAnimationFrame(tick);
    const dt = document.hidden || !lastTime ? 0 : Math.min((time - lastTime) / 1000, 0.04);
    lastTime = time;

    // The bar that the ball is heading for follows it. The other one drifts back to the middle.
    if (vy > 0) {
      bottomX = moveBar(bottomX, bottomW, x, dt);
      topX = moveBar(topX, topW, w * 0.5, dt * 0.4);
    } else {
      topX = moveBar(topX, topW, x, dt);
      bottomX = moveBar(bottomX, bottomW, w * 0.5, dt * 0.4);
    }

    x += vx * dt;
    y += vy * dt;

    if (x <= r) {
      x = r;
      vx = Math.abs(vx);
    } else if (x >= w - r) {
      x = w - r;
      vx = -Math.abs(vx);
    }

    if (vy < 0 && y - r <= topY + barH) {
      y = topY + barH + r + (hitBar(topX, topW) ? 0 : 2);
    } else if (vy > 0 && y + r >= bottomY) {
      y = bottomY - r - (hitBar(bottomX, bottomW) ? 0 : 2);
    }

    draw();
  }

  // Each hit plays the device-to-dashboard drawing again.
  const traces = document.querySelectorAll('.scope-traces, .scope-cursor, .link-packet, .telemetry-pulse, .dashboard-trace');
  function replaySimulation() {
    for (const trace of traces) {
      for (const animation of trace.getAnimations()) {
        animation.currentTime = 0;
        animation.play();
      }
    }
  }

  new ResizeObserver(refreshBounds).observe(overlay);
  addEventListener('resize', refreshBounds, { passive: true });
  refreshBounds();
  draw();
  requestAnimationFrame(tick);
})();
