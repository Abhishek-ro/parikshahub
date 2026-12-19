PH.page('Reviewer', 'reviewer.html');

PH.heading('Sheets a person has to read');

PH.card({
  title: '1. Review queue',
  note: 'Sheets the machine could not read: roll number unreadable, smudged marks, or a second sheet for the same roll number. The id to use below is the id of the review item.',
  fields: [{ name: 'status', label: 'Status', type: 'select', options: ['OPEN', 'RESOLVED', 'REJECTED'] }],
  button: 'Show queue',
  run: (v) => PH.api('scoring', 'GET', `/admin/review?status=${v.status}`),
});

PH.card({
  title: '2. Enter a sheet by hand',
  note: 'One letter per question: A B C D, or a dash for blank.',
  fields: [
    { name: 'id', label: 'Review item id', type: 'number' },
    { name: 'roll', label: 'Roll number', placeholder: 'PH26 and 7 digits' },
    { name: 'answers', label: 'Answers', value: 'ABCDABCDAB' },
  ],
  button: 'Save reading',
  run: (v) => {
    const answers = PH.parseAnswers(v.answers);
    if (answers.indexOf('?') >= 0) throw new Error('a hand entered sheet cannot have ? marks, use A B C D or a dash');
    return PH.api('scoring', 'POST', `/admin/review/${v.id}/resolve`, { rollNo: v.roll, answers: answers });
  },
});

PH.card({
  title: '3. Reject a sheet from the queue',
  fields: [
    { name: 'id', label: 'Review item id', type: 'number' },
    { name: 'reason', label: 'Reason', value: 'Duplicate of a sheet already scored' },
  ],
  button: 'Reject',
  run: (v) => PH.api('scoring', 'POST', `/admin/review/${v.id}/reject`, { reason: v.reason }),
});

PH.card({
  title: '4. Reject any sheet by its sheet id',
  note: 'This is how a quarantined (unreadable file) sheet is cleared, which lets normalisation go ahead.',
  fields: [
    { name: 'id', label: 'Sheet id' },
    { name: 'reason', label: 'Reason', value: 'File is damaged, hub will rescan' },
  ],
  button: 'Reject sheet',
  run: (v) => PH.api('scoring', 'POST', `/admin/sheets/${v.id}/reject`, { reason: v.reason }),
});

PH.card({
  title: '5. Every score a sheet has had',
  fields: [{ name: 'id', label: 'Sheet id' }],
  button: 'Show',
  run: (v) => PH.api('scoring', 'GET', `/admin/sheets/${v.id}/scores`),
});

PH.card({
  title: '6. Sheet counts',
  button: 'Show',
  run: () => PH.api('scoring', 'GET', '/admin/scans/summary'),
});

PH.heading('Objections');

PH.card({
  title: '7. Objections',
  fields: [{ name: 'status', label: 'Status', type: 'select', options: ['PAID', 'AWAITING_FEE', 'UPHELD', 'REJECTED'] }],
  button: 'Show',
  run: (v) => PH.api('scoring', 'GET', `/admin/objections?status=${v.status}`),
});

PH.card({
  title: '8. Rule on a paid objection',
  note: 'Uphold means the candidate was right: the fee is refunded. Sending the same ruling again is safe. The opposite ruling is refused.',
  fields: [
    { name: 'id', label: 'Objection id' },
    { name: 'decision', label: 'Decision', type: 'select', options: ['UPHOLD', 'REJECT'] },
    { name: 'note', label: 'Note', value: 'Checked against the paper' },
    { name: 'keyVersion', label: 'Key version this ruling belongs to (optional)', type: 'number' },
  ],
  button: 'Rule',
  run: (v) => {
    const body = { decision: v.decision, note: v.note };
    if (v.keyVersion) body.keyVersion = Number(v.keyVersion);
    return PH.api('scoring', 'POST', `/admin/objections/${v.id}/ruling`, body);
  },
});

PH.card({
  title: '9. Answer key versions',
  button: 'Show',
  run: () => PH.api('scoring', 'GET', '/admin/keys'),
});
