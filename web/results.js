PH.page('Results', 'results.html');

PH.heading('Public');

PH.card({
  title: '1. Look up a result',
  note: 'No token. Roll number and date of birth. Before the publish minute, or with a wrong date of birth, the answer is the same 404.',
  fields: [
    { name: 'roll', label: 'Roll number', placeholder: 'PH26 and 7 digits' },
    { name: 'dob', label: 'Date of birth', type: 'date' },
  ],
  button: 'Look up',
  run: (v) => PH.api('results', 'GET', `/results/lookup?rollNo=${encodeURIComponent(v.roll)}&dob=${encodeURIComponent(v.dob)}`, undefined, { noAuth: true }),
});

PH.heading('Department (token for role department or admin)');

PH.card({
  title: '2. Merit list',
  note: 'One page at a time, best rank first. Put the last row of a page in as the cursor, as rank:rollNo, to get the next page.',
  fields: [
    { name: 'limit', label: 'Rows', type: 'number', value: '20' },
    { name: 'revision', label: 'Revision (empty means the one in force)', type: 'number' },
    { name: 'cursor', label: 'Cursor', placeholder: '20:PH260000020' },
  ],
  button: 'Show',
  run: (v) => {
    const q = new URLSearchParams({ limit: v.limit || '20' });
    if (v.revision) q.set('revision', v.revision);
    if (v.cursor) q.set('cursor', v.cursor);
    return PH.api('results', 'GET', `/merit?${q.toString()}`);
  },
});

PH.card({
  title: '3. Result revisions',
  button: 'Show',
  run: () => PH.api('results', 'GET', '/admin/results/revisions'),
});
