PH.page('Candidate', 'candidate.html');

const me = () => PH.get('ph_applicant');
const lastPayment = () => PH.get('ph_payment');
const lastObjection = () => PH.get('ph_objection');

PH.heading('Apply and pay');

PH.card({
  title: '1. Register',
  note: 'Public. A candidate token comes back and is saved, so the other boxes act as this candidate.',
  fields: [
    { name: 'fullName', label: 'Full name', value: 'Asha Verma' },
    { name: 'dateOfBirth', label: 'Date of birth', type: 'date', value: '2003-05-14' },
    { name: 'email', label: 'Email', value: 'asha@example.com' },
    { name: 'phone', label: 'Phone', value: '9876543210' },
    { name: 'd1', label: 'District, first choice', value: 'Pune' },
    { name: 'd2', label: 'District, second choice', value: 'Nashik' },
    { name: 'd3', label: 'District, third choice', value: 'Nagpur' },
    { name: 'needsGroundFloor', label: 'Needs a ground floor seat', type: 'checkbox' },
    { name: 'needsScribe', label: 'Needs a scribe', type: 'checkbox' },
    { name: 'waiverEligible', label: 'Fee waiver', type: 'checkbox' },
  ],
  button: 'Register',
  run: async (v) => {
    const body = {
      fullName: v.fullName,
      dateOfBirth: v.dateOfBirth,
      districtPreferences: [v.d1, v.d2, v.d3],
      needsGroundFloor: v.needsGroundFloor,
      needsScribe: v.needsScribe,
      waiverEligible: v.waiverEligible,
    };
    if (v.email) body.email = v.email;
    if (v.phone) body.phone = v.phone;
    const r = await PH.api('registration', 'POST', '/applicants', body, { noAuth: true });
    if (r.ok) {
      PH.setToken(r.data.token);
      PH.set('ph_applicant', r.data.applicantId);
      PH.refresh();
    }
    return r;
  },
});

PH.card({
  title: '2. My application',
  fields: [{ name: 'id', label: 'Applicant id', value: me }],
  button: 'Show',
  run: (v) => PH.api('registration', 'GET', `/applicants/${v.id}`),
});

PH.card({
  title: '3. Start the exam fee payment',
  note: 'Safe to press again. It returns the payment that is already running.',
  fields: [{ name: 'id', label: 'Applicant id', value: me }],
  button: 'Start payment',
  run: async (v) => {
    const r = await PH.api('registration', 'POST', `/applicants/${v.id}/fee-payment`);
    if (r.ok && r.data.paymentId) {
      PH.set('ph_payment', r.data.paymentId);
      PH.refresh();
    }
    return r;
  },
});

PH.card({
  title: '4. Pay at the gateway (simulator)',
  note: 'Tells the simulated gateway that this payment succeeded or failed. The gateway then calls us back and we check the real status with it. Works for the exam fee and the objection fee.',
  fields: [
    { name: 'paymentId', label: 'Payment id', value: lastPayment },
    { name: 'outcome', label: 'Outcome', type: 'select', options: ['SUCCEEDED', 'FAILED'] },
  ],
  button: 'Send to gateway',
  run: (v) => PH.api('gateway', 'POST', `/control/pay/${v.paymentId}`, { outcome: v.outcome }, { noAuth: true }),
});

PH.card({
  title: '5. Fee payment status',
  fields: [{ name: 'id', label: 'Applicant id', value: me }],
  button: 'Check',
  run: (v) => PH.api('registration', 'GET', `/applicants/${v.id}/fee-payment`),
});

PH.heading('Seat and admit card');

PH.card({
  title: '6. My seat',
  fields: [{ name: 'id', label: 'Applicant id', value: me }],
  button: 'Show',
  run: (v) => PH.api('allocation', 'GET', `/applicants/${v.id}/seat`),
});

PH.card({
  title: '7. Admit card status',
  fields: [{ name: 'id', label: 'Applicant id', value: me }],
  button: 'Show',
  run: (v) => PH.api('allocation', 'GET', `/applicants/${v.id}/admit-card`),
});

PH.card({
  title: '8. Download admit card',
  note: 'A PDF comes back when the card is ready. HTTP 202 means it is still being made, try again in a few seconds.',
  fields: [{ name: 'id', label: 'Applicant id', value: me }],
  button: 'Download',
  run: (v) => PH.api('allocation', 'GET', `/applicants/${v.id}/admit-card/download`),
});

PH.card({
  title: '9. Ask for a new card version',
  fields: [
    { name: 'id', label: 'Applicant id', value: me },
    { name: 'reason', label: 'Reason', type: 'select', options: ['PHOTO_UPDATE', 'CORRECTION'] },
  ],
  button: 'Reissue',
  run: (v) => PH.api('allocation', 'POST', `/applicants/${v.id}/admit-card/reissue`, { reason: v.reason }),
});

PH.card({
  title: '10. Check a card from its QR token',
  note: 'Public. The token is in the admit card status.',
  fields: [{ name: 'token', label: 'Verify token' }],
  button: 'Verify',
  run: (v) => PH.api('allocation', 'GET', `/verify/${v.token}`, undefined, { noAuth: true }),
});

PH.heading('Objections and refunds');

PH.card({
  title: '11. Raise an objection',
  note: 'Needs a published key and a card. Raising the same question twice returns the first objection.',
  fields: [
    { name: 'questionNo', label: 'Question number', type: 'number', value: '1' },
    { name: 'claimedAnswer', label: 'Answer you think is right', type: 'select', options: ['', 'A', 'B', 'C', 'D'] },
    { name: 'reason', label: 'Reason (at least 5 characters)', value: 'Two options look correct to me' },
  ],
  button: 'Raise',
  run: async (v) => {
    const body = { questionNo: Number(v.questionNo), reason: v.reason };
    if (v.claimedAnswer) body.claimedAnswer = v.claimedAnswer;
    const r = await PH.api('scoring', 'POST', '/objections', body);
    if (r.ok && r.data.id) {
      PH.set('ph_objection', r.data.id);
      PH.refresh();
    }
    return r;
  },
});

PH.card({
  title: '12. My objections',
  button: 'Show',
  run: () => PH.api('scoring', 'GET', '/objections/mine'),
});

PH.card({
  title: '13. Start the objection fee payment',
  note: 'After this, use box 4 with the new payment id. If it says the objection is not known yet, wait a second and press again.',
  fields: [{ name: 'id', label: 'Objection id', value: lastObjection }],
  button: 'Start payment',
  run: async (v) => {
    const r = await PH.api('registration', 'POST', `/objections/${v.id}/fee-payment`);
    if (r.ok && r.data.paymentId) {
      PH.set('ph_payment', r.data.paymentId);
      PH.refresh();
    }
    return r;
  },
});

PH.card({
  title: '14. Objection fee status',
  fields: [{ name: 'id', label: 'Objection id', value: lastObjection }],
  button: 'Check',
  run: (v) => PH.api('registration', 'GET', `/objections/${v.id}/fee-payment`),
});

PH.card({
  title: '15. My refunds',
  fields: [{ name: 'id', label: 'Applicant id', value: me }],
  button: 'Show',
  run: (v) => PH.api('registration', 'GET', `/applicants/${v.id}/refunds`),
});
