PH.page('Admin', 'admin.html');

const soon = () => {
  const d = new Date(Date.now() + 5 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

PH.heading('Centres and allocation');

PH.card({
  title: '1. Create or replace a centre',
  note: 'Seats are per shift. Ground floor and scribe seats are part of the total, not extra.',
  fields: [
    { name: 'id', label: 'Centre id', value: 'centre-pune-1' },
    { name: 'name', label: 'Name', value: 'Pune City College' },
    { name: 'district', label: 'District', value: 'Pune' },
    {
      name: 'slots',
      label: 'Slots (JSON)',
      type: 'textarea',
      value: '[\n  {"shift": 1, "seats": 100, "groundFloorSeats": 10, "scribeSeats": 5},\n  {"shift": 2, "seats": 100, "groundFloorSeats": 10, "scribeSeats": 5},\n  {"shift": 3, "seats": 100, "groundFloorSeats": 10, "scribeSeats": 5}\n]',
    },
  ],
  button: 'Save centre',
  run: (v) => PH.api('allocation', 'PUT', `/admin/centres/${v.id}`, { name: v.name, district: v.district, slots: JSON.parse(v.slots) }),
});

PH.card({
  title: '2. Run the allocation',
  note: 'Seats everyone who has paid or has a waiver. Preferences go in rounds: every first choice before any second choice.',
  button: 'Run allocation',
  run: () => PH.api('allocation', 'POST', '/admin/allocation/runs'),
});

PH.card({
  title: '3. Allocation runs',
  button: 'Show',
  run: () => PH.api('allocation', 'GET', '/admin/allocation/runs'),
});

PH.card({
  title: '4. People without a seat',
  button: 'Show',
  run: () => PH.api('allocation', 'GET', '/admin/allocation/unallocated'),
});

PH.card({
  title: '5. Cancel a centre',
  note: 'Moves its candidates to other seats and queues new admit card versions for them.',
  fields: [{ name: 'id', label: 'Centre id', value: 'centre-pune-1' }],
  button: 'Cancel centre',
  run: (v) => PH.api('allocation', 'POST', `/admin/centres/${v.id}/cancel`),
});

PH.heading('Admit cards');

PH.card({
  title: '6. Generate admit cards for everyone with a seat',
  button: 'Generate',
  run: async (v) => {
    const r = await PH.api('allocation', 'POST', '/admin/admit-cards/generate');
    if (r.ok && r.data.batchId) PH.set('ph_cardbatch', r.data.batchId);
    PH.refresh();
    return r;
  },
});

PH.card({
  title: '7. Card batch progress',
  fields: [{ name: 'id', label: 'Batch id', value: () => PH.get('ph_cardbatch') }],
  button: 'Show',
  run: (v) => PH.api('allocation', 'GET', `/admin/admit-cards/batches/${v.id}`),
});

PH.heading('Answer keys and marks');

PH.card({
  title: '8. Publish the first answer key',
  note: 'One line of letters per shift, one letter per question. Leave a shift empty to skip it.',
  fields: [
    { name: 'reason', label: 'Reason', value: 'Official key from the paper setters' },
    { name: 's1', label: 'Shift 1 answers', value: 'ABCDABCDABCDABCDABCD' },
    { name: 's2', label: 'Shift 2 answers', value: 'BCDABCDABCDABCDABCDA' },
    { name: 's3', label: 'Shift 3 answers', value: 'CDABCDABCDABCDABCDAB' },
  ],
  button: 'Publish key',
  run: (v) => {
    const shifts = [];
    [v.s1, v.s2, v.s3].forEach((text, i) => {
      if (text) shifts.push({ shift: i + 1, answers: PH.parseAnswers(text) });
    });
    return PH.api('scoring', 'POST', '/admin/keys/initial', { reason: v.reason, shifts: shifts });
  },
});

PH.card({
  title: '9. Change an answer or drop a question',
  note: 'Dropped means everyone gets full marks for it. This re-scores every sheet against the new key.',
  fields: [
    { name: 'reason', label: 'Reason (at least 5 characters)', value: 'Question had two correct options' },
    { name: 'shift', label: 'Shift', type: 'number', value: '1' },
    { name: 'question', label: 'Question number', type: 'number', value: '1' },
    { name: 'what', label: 'New answer', type: 'select', options: ['A', 'B', 'C', 'D', 'DROP THE QUESTION'] },
  ],
  button: 'Publish revision',
  run: (v) => {
    const change = { shift: Number(v.shift), question: Number(v.question) };
    if (v.what === 'DROP THE QUESTION') change.dropped = true;
    else change.answer = v.what;
    return PH.api('scoring', 'POST', '/admin/keys/revisions', { reason: v.reason, changes: [change] });
  },
});

PH.card({
  title: '10. Key versions and revision runs',
  button: 'Show both',
  run: async () => {
    const keys = await PH.api('scoring', 'GET', '/admin/keys');
    const runs = await PH.api('scoring', 'GET', '/admin/revisions');
    return { status: keys.ok && runs.ok ? 200 : 500, data: { keys: keys.data, revisions: runs.data } };
  },
});

PH.card({
  title: '11. Normalise the marks',
  note: 'Refused while sheets are unread, in review, quarantined or could not be scored, and while a revision run is open. The refusal says why.',
  button: 'Start normalisation',
  run: () => PH.api('scoring', 'POST', '/admin/normalisations'),
});

PH.card({
  title: '12. Latest normalisation',
  button: 'Show',
  run: () => PH.api('scoring', 'GET', '/admin/normalisations/latest'),
});

PH.heading('Results');

PH.card({
  title: '13. Can results be staged now?',
  button: 'Check',
  run: () => PH.api('results', 'GET', '/admin/results/readiness'),
});

PH.card({
  title: '14. Stage results for a publish time',
  note: 'Nobody can see a result before this minute. The system clock decides, and it can be moved for a demo (see the note at the bottom).',
  fields: [
    { name: 'when', label: 'Publish at (your local time)', type: 'datetime-local', value: soon },
    { name: 'reason', label: 'Reason', value: 'First publication' },
  ],
  button: 'Stage results',
  run: (v) => PH.api('results', 'POST', '/admin/results/revisions', { publishAt: new Date(v.when).toISOString(), reason: v.reason }),
});

PH.card({
  title: '15. Result revisions',
  button: 'Show',
  run: () => PH.api('results', 'GET', '/admin/results/revisions'),
});

PH.card({
  title: '16. Every staged score of one roll number',
  fields: [{ name: 'roll', label: 'Roll number' }],
  button: 'Show',
  run: (v) => PH.api('results', 'GET', `/admin/results/candidates/${v.roll}`),
});

PH.heading('Money');

PH.card({
  title: '17. Refunds',
  fields: [{ name: 'status', label: 'Status', type: 'select', options: ['', 'PENDING', 'SUCCEEDED', 'FAILED'] }],
  button: 'Show',
  run: (v) => PH.api('registration', 'GET', `/admin/refunds${v.status ? `?status=${encodeURIComponent(v.status)}` : ''}`),
});

PH.card({
  title: '18. Settle a disputed payment',
  note: 'A payment is disputed when the gateway callback and the gateway status disagree, or a success arrives for a payment we had already failed. Look at the gateway, then say which way it went.',
  fields: [
    { name: 'id', label: 'Payment id' },
    { name: 'outcome', label: 'Outcome', type: 'select', options: ['SUCCEEDED', 'FAILED'] },
  ],
  button: 'Settle',
  run: (v) => PH.api('registration', 'POST', `/admin/payments/${v.id}/resolve-dispute`, { outcome: v.outcome }),
});

PH.heading('Checks');

PH.card({
  title: '19. Health of every service',
  button: 'Check',
  run: async () => {
    const names = ['registration', 'allocation', 'scoring', 'results', 'gateway'];
    const out = {};
    for (const name of names) {
      try {
        const r = await PH.api(name, 'GET', '/health', undefined, { noAuth: true });
        out[name] = r.ok ? 'up' : `HTTP ${r.status}`;
      } catch (err) {
        out[name] = 'not reachable';
      }
    }
    return JSON.stringify(out, null, 2);
  },
});

PH.card({
  title: '20. Run every audit',
  note: 'Each service checks its own rules against its own database: fees, refunds, seats, cards, scans, marks, objections, results.',
  button: 'Run audits',
  run: async () => {
    const audits = [
      ['fees', 'registration', '/admin/audit/fees'],
      ['refunds', 'registration', '/admin/audit/refunds'],
      ['allocation', 'allocation', '/admin/audit/allocation'],
      ['admit cards', 'allocation', '/admin/audit/admit-cards'],
      ['scans', 'scoring', '/admin/audit/scans'],
      ['scoring', 'scoring', '/admin/audit/scoring'],
      ['objections', 'scoring', '/admin/audit/objections'],
      ['results', 'results', '/admin/audit/results'],
    ];
    const answers = await Promise.all(audits.map((a) => PH.api(a[1], 'GET', a[2])));
    const summary = {};
    const details = {};
    answers.forEach((r, i) => {
      summary[audits[i][0]] = r.ok ? (r.data.ok ? 'ok' : 'FAILED') : `HTTP ${r.status}`;
      details[audits[i][0]] = r.data;
    });
    const allOk = Object.values(summary).every((s) => s === 'ok');
    return `${allOk ? 'ALL AUDITS OK' : 'AT LEAST ONE AUDIT FAILED'}\n${JSON.stringify(summary, null, 2)}\n\n${JSON.stringify(details, null, 2)}`;
  },
});

document.getElementById('app').appendChild(
  PH.el('p', {
    class: 'lead',
    text: 'Moving the clock for a demo has no button here. It is a value in Redis: docker compose exec redis redis-cli SET clock:offset_ms 120000 makes every service think it is two minutes later. Set it back to 0 afterwards.',
  }),
);
