(function () {
  const PAGES = [
    ['index.html', 'Home'],
    ['candidate.html', 'Candidate'],
    ['hub.html', 'Hub'],
    ['reviewer.html', 'Reviewer'],
    ['admin.html', 'Admin'],
    ['results.html', 'Results'],
  ];
  const SUBTITLES = {
    'index.html': ['ParikshaHub', 'An exam platform: registration, seats, admit cards, scanned sheets, marks and results. One page per role.'],
    'candidate.html': ['Candidate', 'Register, pay the fee, see your seat and admit card, raise an objection.'],
    'hub.html': ['Hub', 'Open a batch, upload scanned answer sheets and attendance.'],
    'reviewer.html': ['Reviewer', 'Unreadable sheets and rulings on objections.'],
    'admin.html': ['Admin', 'Centres, allocation, admit cards, answer keys, normalisation, results and audits.'],
    'results.html': ['Results', 'Public lookup, merit list and result revisions.'],
  };
  const autoFields = [];
  let currentGrid = null;
  let tokenKey = 'ph_token';

  function get(key) {
    try {
      return window.localStorage.getItem(key) || '';
    } catch (e) {
      return '';
    }
  }

  function set(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch (e) {
      return;
    }
  }

  function del(key) {
    try {
      window.localStorage.removeItem(key);
    } catch (e) {
      return;
    }
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    Object.entries(attrs || {}).forEach(function (pair) {
      if (pair[0] === 'text') node.textContent = pair[1];
      else if (pair[0] === 'class') node.className = pair[1];
      else node.setAttribute(pair[0], pair[1]);
    });
    (children || []).forEach(function (child) {
      node.appendChild(child);
    });
    return node;
  }

  function decodeToken(token) {
    try {
      const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      return JSON.parse(atob(part));
    } catch (e) {
      return null;
    }
  }

  function token() {
    return get(tokenKey);
  }

  function setToken(value) {
    set(tokenKey, value);
  }

  function claims() {
    return decodeToken(token());
  }

  async function api(service, method, path, body, opts) {
    const options = opts || {};
    const headers = Object.assign({}, options.headers || {});
    const current = token();
    if (current && !options.noAuth) headers.authorization = 'Bearer ' + current;
    let payload;
    if (body instanceof Uint8Array) {
      payload = body;
    } else if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch('/api/' + service + path, { method: method, headers: headers, body: payload });
    const type = res.headers.get('content-type') || '';
    let data;
    if (type.indexOf('json') >= 0) data = await res.json();
    else if (type.indexOf('pdf') >= 0) data = await res.blob();
    else data = await res.text();
    return { status: res.status, ok: res.ok, data: data };
  }

  async function sha256hex(bytes) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest))
      .map(function (b) {
        return b.toString(16).padStart(2, '0');
      })
      .join('');
  }

  function parseAnswers(text) {
    return text
      .replace(/\s+/g, '')
      .split('')
      .map(function (ch) {
        const up = ch.toUpperCase();
        if (up === '-') return null;
        if (up === '?') return '?';
        if ('ABCD'.indexOf(up) >= 0) return up;
        throw new Error('answers can only have A B C D, - for blank and ? for smudged. Got "' + ch + '"');
      });
  }

  async function sheetBytes(roll, answers, damage) {
    const body = JSON.stringify({ roll: roll || null, answers: answers });
    const digest = await sha256hex(new TextEncoder().encode(body));
    const flipped = digest.slice(0, -1) + (digest.slice(-1) === '0' ? '1' : '0');
    const trailer = '#' + (damage ? flipped : digest);
    return new TextEncoder().encode('PHSCAN1\n' + body + '\n' + trailer + '\n');
  }

  function show(box, result) {
    box.className = 'out show';
    box.textContent = '';
    if (!result || typeof result.status !== 'number') {
      box.textContent = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
      return;
    }
    const line = el('span', { class: 'st ' + (result.status < 300 ? 'ok' : 'bad'), text: 'HTTP ' + result.status });
    box.appendChild(line);
    if (typeof Blob !== 'undefined' && result.data instanceof Blob) {
      const url = URL.createObjectURL(result.data);
      box.appendChild(el('a', { href: url, target: '_blank', text: 'Open the PDF (' + result.data.size + ' bytes)' }));
      return;
    }
    const text = typeof result.data === 'string' ? result.data : JSON.stringify(result.data, null, 2);
    box.appendChild(document.createTextNode(text));
  }

  function field(def, form) {
    const id = 'f_' + Math.random().toString(36).slice(2, 8);
    let input;
    if (def.type === 'textarea') {
      input = el('textarea', { id: id, name: def.name });
    } else if (def.type === 'select') {
      input = el(
        'select',
        { id: id, name: def.name },
        def.options.map(function (o) {
          return el('option', { value: o, text: o });
        }),
      );
    } else {
      input = el('input', { id: id, name: def.name, type: def.type || 'text' });
    }
    if (def.type === 'checkbox') {
      input.checked = !!def.value;
    } else if (typeof def.value === 'function') {
      const auto = { input: input, fn: def.value, dirty: false };
      input.value = def.value() || '';
      input.addEventListener('input', function () {
        auto.dirty = true;
      });
      autoFields.push(auto);
    } else if (def.value !== undefined && def.type !== 'file') {
      input.value = def.value;
    }
    if (def.placeholder) input.setAttribute('placeholder', def.placeholder);
    const label = el('label', { class: def.type === 'checkbox' ? 'check' : '', for: id });
    if (def.type === 'checkbox') {
      label.appendChild(input);
      label.appendChild(document.createTextNode(def.label || def.name));
    } else {
      label.appendChild(document.createTextNode(def.label || def.name));
      label.appendChild(input);
    }
    form.appendChild(label);
    return input;
  }

  function values(inputs) {
    const out = {};
    Object.keys(inputs).forEach(function (name) {
      const input = inputs[name];
      if (input.type === 'checkbox') out[name] = input.checked;
      else if (input.type === 'file') out[name] = input.files && input.files[0];
      else out[name] = input.value.trim ? input.value.trim() : input.value;
    });
    return out;
  }

  function card(def) {
    const grid = currentGrid || heading('');
    const box = el('pre', { class: 'out' });
    const form = el('form', { class: 'card' });
    const heading3 = el('h3', {});
    const numbered = /^(\d+)\.\s+(.*)$/.exec(def.title || '');
    if (numbered) {
      heading3.appendChild(el('span', { class: 'num', text: numbered[1] }));
      heading3.appendChild(document.createTextNode(numbered[2]));
    } else {
      heading3.textContent = def.title || '';
    }
    form.appendChild(heading3);
    if (def.note) form.appendChild(el('p', { class: 'note', text: def.note }));
    const inputs = {};
    (def.fields || []).forEach(function (f) {
      inputs[f.name] = field(f, form);
    });
    const button = el('button', { type: 'submit', text: def.button || 'Send' });
    form.appendChild(button);
    form.appendChild(box);
    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      button.disabled = true;
      try {
        show(box, await def.run(values(inputs)));
      } catch (err) {
        show(box, { status: 0, data: String(err && err.message ? err.message : err) });
      }
      button.disabled = false;
    });
    grid.appendChild(form);
    return form;
  }

  function heading(text) {
    const main = document.getElementById('app');
    if (text) main.appendChild(el('h2', { text: text }));
    const grid = el('div', { class: 'grid' });
    main.appendChild(grid);
    currentGrid = grid;
    return grid;
  }

  function refresh() {
    autoFields.forEach(function (auto) {
      if (!auto.dirty) auto.input.value = auto.fn() || '';
    });
    renderWho();
  }

  function renderWho() {
    const who = document.getElementById('who');
    if (!who) return;
    const c = claims();
    if (!c) {
      who.textContent = token() ? 'This does not look like a token' : 'No token yet';
      return;
    }
    const left = c.exp ? Math.round((c.exp * 1000 - Date.now()) / 60000) : null;
    who.textContent = 'role ' + c.role + ', subject ' + c.sub + (left === null ? '' : left > 0 ? ', ' + left + ' min left' : ', EXPIRED');
  }

  function page(title, here) {
    tokenKey = 'ph_token_' + here;
    document.title = title + ' | ParikshaHub';
    const nav = el('header', {}, [el('h1', { text: 'ParikshaHub' })]);
    PAGES.forEach(function (p) {
      nav.appendChild(el('a', { href: p[0], text: p[1], class: p[0] === here ? 'here' : '' }));
    });
    const tokenInput = el('input', { id: 'tokenInput', placeholder: 'Paste a token here (npm run token -- admin)', value: token() });
    const save = el('button', { type: 'button', text: 'Use this token' });
    const clear = el('button', { type: 'button', text: 'Clear' });
    save.addEventListener('click', function () {
      setToken(tokenInput.value.trim());
      refresh();
    });
    clear.addEventListener('click', function () {
      del(tokenKey);
      del('ph_applicant');
      del('ph_payment');
      del('ph_objection');
      tokenInput.value = '';
      refresh();
    });
    const bar = el('div', { class: 'tokenbar' }, [tokenInput, save, clear, el('span', { id: 'who', class: 'who' })]);
    const app = document.getElementById('app');
    document.body.insertBefore(bar, app);
    document.body.insertBefore(nav, bar);
    const words = SUBTITLES[here];
    if (words && app) {
      app.insertBefore(el('div', { class: 'hero' }, [el('h1', { text: words[0] }), el('p', { text: words[1] })]), app.firstChild);
    }
    renderWho();
  }

  function syncTokenBox() {
    const box = document.getElementById('tokenInput');
    if (box) box.value = token();
  }

  window.PH = {
    get: get,
    set: set,
    api: api,
    page: page,
    card: card,
    heading: heading,
    refresh: function () {
      refresh();
      syncTokenBox();
    },
    claims: claims,
    token: token,
    setToken: setToken,
    sha256hex: sha256hex,
    parseAnswers: parseAnswers,
    sheetBytes: sheetBytes,
    el: el,
    show: show,
  };
})();
