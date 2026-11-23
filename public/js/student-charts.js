(function () {
  const canvas = document.getElementById('chart-months');
  if (!canvas) return;

  const topList = document.getElementById('my-top-list');
  const rate = document.getElementById('on-time-rate');
  let chart = null;
  let data = null;

  const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();

  function swap(showContent) {
    document.querySelectorAll('[data-skel]').forEach((el) => { el.hidden = showContent; });
    document.querySelectorAll('[data-chart-content]').forEach((el) => { el.hidden = !showContent; });
  }

  function drawList() {
    topList.textContent = '';
    if (!data.top.length) {
      const li = document.createElement('li');
      li.className = 'muted';
      li.textContent = 'Nothing borrowed yet.';
      topList.appendChild(li);
      return;
    }
    const max = Math.max(...data.top.map((t) => t.count));
    data.top.forEach((t) => {
      const li = document.createElement('li');
      const row = document.createElement('div');
      row.className = 'rank-row';
      const name = document.createElement('span');
      name.className = 'rank-name notranslate';
      name.setAttribute('translate', 'no');
      name.textContent = t.name;
      const count = document.createElement('span');
      count.className = 'rank-count';
      count.textContent = t.count + 'x';
      row.append(name, count);
      const track = document.createElement('div');
      track.className = 'rank-track';
      const fill = document.createElement('div');
      fill.className = 'rank-fill';
      fill.style.width = Math.round((t.count / max) * 100) + '%';
      track.appendChild(fill);
      li.append(row, track);
      topList.appendChild(li);
    });
  }

  function draw() {
    if (chart) chart.destroy();
    Chart.defaults.font.family = "'Figtree', 'Segoe UI', system-ui, sans-serif";
    Chart.defaults.color = css('--muted');

    chart = new Chart(canvas, {
      type: 'bar',
      data: {
        labels: data.months.map((m) => m.label),
        datasets: [{ label: 'Requests', data: data.months.map((m) => m.count), backgroundColor: '#3B82F6', borderRadius: 8, maxBarThickness: 34 }],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { grid: { display: false }, border: { display: false } },
          y: { beginAtZero: true, ticks: { precision: 0 }, grid: { color: css('--line') }, border: { display: false } },
        },
      },
    });

    rate.textContent = data.returned ? Math.round((data.onTime / data.returned) * 100) + '%' : '—';
    drawList();
  }

  fetch('/api/my-stats', { headers: { Accept: 'application/json' }, credentials: 'same-origin' })
    .then((r) => {
      if (!r.ok || !(r.headers.get('content-type') || '').includes('json')) throw new Error('bad response');
      return r.json();
    })
    .then((d) => { data = d; swap(true); draw(); })
    .catch(() => {
      document.querySelectorAll('[data-skel]').forEach((el) => { el.hidden = true; });
      document.getElementById('my-charts-error').hidden = false;
    });

  new MutationObserver(() => { if (data) draw(); })
    .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
})();